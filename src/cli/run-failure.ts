// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { type TurnAnswerEntry, turnAnswer } from "../core/answer-segments.js";
import { readPancodeVersion } from "../core/package-root.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { compromisedSuccess } from "../domains/dispatch/gate-verdict.js";
import type { RunCallUsage } from "../domains/dispatch/run-call-usage.js";
import type { RunResult, RunResultOutput } from "../domains/dispatch/types.js";
import { CITATION_CHECK_PREFIX } from "../domains/safety/citation-check-prefix.js";
import { redactUrlCredentials } from "../lib/secrets/redaction.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { serializeJsonLine, setFrameProjector } from "./modes/jsonl.js";
import type {
	RunJsonDispatchedRunOutcome,
	RunJsonDispatchSettlementFrame,
	RunJsonFrame,
	RunJsonResultFrame,
	RunJsonRunEndFrame,
	RunJsonVerifyFrame,
	RunJsonVerifyResult,
} from "./modes/run-json-schema.js";
import {
	compactRunUsage,
	compactScopeUsage,
	createToolCallIdMinter,
	RUN_RESULT_SCHEMA_VERSION,
	type RunAnswerDelivery,
	type RunBudgetRefusalV2,
	type RunCauseCode,
	type RunCompletionV2,
	type RunDispatchedRunV2,
	type RunExitFact,
	type RunLimitsV2,
	type RunResultEnvelopeV2,
	type RunSteerFrameV2,
	type RunUsageV2,
	resolveRunExit,
	type SettledRunEnvelope,
	signalForExitCode,
	verifyChecksV2,
} from "./modes/run-json-schema-v2.js";
import { flushRawStdout, isStdoutDead, writeRawStdout, writeStdoutAtExit } from "./output-guard.js";
import type { RecordedScriptedAnswer } from "./run-answers.js";
import type { KeyedRun } from "./run-keyed.js";

/**
 * The C17 slugs a refusal before any work names as its own v2 cause (SPEC C17, 6.2-6.9); any other slug, `usage`
 * included, reads `not_started`.
 */
const RUN_REFUSAL_SLUGS = [
	"unknown_flag",
	"flag_conflict",
	"empty_task",
	"task_file_conflict",
	"task_flag_conflict",
	"task_authority",
	"schema_unsupported",
	"not_configured",
	"session_live",
	"idempotency_conflict",
	"io",
] as const satisfies ReadonlyArray<RunCauseCode>;

type RunRefusalSlug = (typeof RUN_REFUSAL_SLUGS)[number];

/** A refusal before work as its producer states it: the C17 slug and the diagnostic text. */
export interface RunRefusal {
	readonly slug: RunRefusalSlug;
	readonly message: string;
}

function isRunRefusalSlug(slug: ErrorSlug | RunRefusalSlug): slug is RunRefusalSlug {
	return (RUN_REFUSAL_SLUGS as ReadonlyArray<ErrorSlug | RunRefusalSlug>).includes(slug);
}

interface RunFailureState {
	pending: boolean;
	diagnostic?: string;
	/** The first refusal written with a slug of its own, as written; it names the exit-2 cause. */
	refusal?: RunRefusal;
}

const runFailureState = new AsyncLocalStorage<RunFailureState>();

/** Keep the first refusal that carries a narrower slug than `not_started`; later ones do not displace it. */
function noteRefusal(state: RunFailureState, slug: ErrorSlug | RunRefusalSlug | undefined, message: string): void {
	if (state.refusal === undefined && slug !== undefined && isRunRefusalSlug(slug)) state.refusal = { slug, message };
}

/**
 * Write a run diagnostic to stderr. `slug` is the C17 slug its producer gave it; written before run output starts,
 * a refusal slug becomes the exit-2 cause.
 */
export function writeRunDiagnostic(text: string, slug?: ErrorSlug | RunRefusalSlug): void {
	// A diagnostic can quote a failure's message, and it reaches stderr and a turn_end frame's error alike (#446).
	const shown = redactUrlCredentials(text);
	const state = runFailureState.getStore();
	if (state?.pending) {
		state.diagnostic = shown.trim();
		noteRefusal(state, slug, state.diagnostic);
	}
	process.stderr.write(shown);
}

/** Shared `--require-priced` refusal text for both `--dry-run` and live preflight. */
export function unpricedRoutesRefusalMessage(unpriced: ReadonlyArray<string>, delegating: boolean): string {
	return `pancode run: --require-priced: routes this run can reach have no known pricing: ${unpriced.join(", ")}; declare connections[].pricing for them${delegating ? " or add --no-delegate if only worker routes are listed" : ""}\n`;
}

/**
 * A refusal the main run makes after boot but before its turn (`--require-priced`): written like any diagnostic and
 * kept for the exit-2 cause even though run output has started.
 */
export function writeRunRefusal(text: string, slug: RunRefusalSlug): void {
	writeRunDiagnostic(text, slug);
	const state = runFailureState.getStore();
	if (state && !state.pending) noteRefusal(state, slug, redactUrlCredentials(text).trim());
}

/**
 * The cause of an exit-2 refusal before any work: the slug its producer gave it, or `not_started` for a refusal
 * with none narrower (`usage`, or no slug at all).
 */
function startRefusalCause(refusal: RunRefusal | undefined): { code: RunCauseCode; message?: string } {
	if (refusal === undefined) return { code: "not_started" };
	return { code: refusal.slug, message: refusal.message };
}

export function startRunOutput(): void {
	const state = runFailureState.getStore();
	if (state) state.pending = false;
}

/** The answer text mode printed on stdout, the validated structured JSON when there is one; `-o` holds it (CLI-P22). */
let textAnswer: string | undefined;

/** Hand the text-mode `-o` writer the answer just printed on stdout, without its closing newline. */
export function noteTextAnswer(text: string): void {
	textAnswer = text;
}

/**
 * A text-mode run (no `--output-format json|stream-json`, whose writer is withRunResultV2): owns `--exit-code`
 * completion mapping and optional SPEC 6.6 `-o` writing (stale file removed at preflight, missing directory exit 2,
 * atomic write only on exit 0, failed write exit 1) on both return and coordinated-shutdown (`process.exit`) paths,
 * leaving every byte text mode prints as it was written (CLI-P14, CLI-P22).
 */
export async function withRunFailureReporting(
	run: () => Promise<number>,
	output?: OutputLastMessageRequest,
	exitCodeFlag = false,
): Promise<number> {
	runCompletion = undefined;
	const resolved = output !== undefined ? resolveRunPath(output.path, output.cwd) : undefined;
	if (resolved !== undefined) {
		if (!prepareOutputTarget(resolved)) return 2;
		structuredNote = undefined;
		textAnswer = undefined;
	}
	if (resolved === undefined && !exitCodeFlag) return run();
	// CLI-P22: a coordinated shutdown calls process.exit before run() returns, so `--exit-code` and `-o` settle here too.
	let settled = false;
	const settle = (code: number): boolean => {
		if (resolved === undefined || settled || code !== 0) return true;
		settled = true;
		return writeOutputFile(resolved, `${textAnswer ?? ""}\n`);
	};
	const onExit = (rawExitCode: number): void => {
		const exitCode = completionExitCode(rawExitCode, exitCodeFlag);
		if (exitCode !== rawExitCode) process.exitCode = exitCode;
		if (settle(exitCode)) return;
		process.stderr.write(`pancode run: --output-last-message could not be written: ${resolved}\n`);
		process.exitCode = 1;
	};
	process.once("exit", onExit);
	let rawCode: number;
	try {
		rawCode = await run();
	} finally {
		process.off("exit", onExit);
	}
	const code = completionExitCode(rawCode, exitCodeFlag);
	if (settle(code)) return code;
	writeRunDiagnostic(`pancode run: --output-last-message could not be written: ${resolved}\n`);
	return 1;
}

/** `-o` as the caller gave it; the path resolves against the run directory (SPEC 6.2). */
interface OutputLastMessageRequest {
	path: string;
	cwd?: string;
}

function resolveRunPath(target: string, cwd?: string): string {
	return path.resolve(cwd !== undefined ? path.resolve(cwd) : process.cwd(), target);
}

/** SPEC 6.6: a stale `-o` file is removed at preflight; false (refusal written) when its directory does not exist or it is a directory. */
function prepareOutputTarget(resolved: string): boolean {
	if (!existsSync(path.dirname(resolved))) {
		writeRunDiagnostic(`pancode run: --output-last-message directory does not exist: ${path.dirname(resolved)}\n`);
		return false;
	}
	try {
		if (statSync(resolved).isDirectory()) {
			writeRunDiagnostic(`pancode run: --output-last-message is a directory: ${resolved}\n`, "io");
			return false;
		}
	} catch {
		// Absent path or broken symlink: rmSync below handles it.
	}
	try {
		rmSync(resolved, { force: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EISDIR" || code === "ERR_FS_EISDIR") {
			writeRunDiagnostic(`pancode run: --output-last-message is a directory: ${resolved}\n`, "io");
			return false;
		}
		throw error;
	}
	return true;
}

/** `-o` is written once, by temp file and rename; false when the write failed, which leaves no file. */
function writeOutputFile(resolved: string, bytes: string): boolean {
	try {
		safeResourceWrite(resolved, bytes);
		return true;
	} catch {
		return false;
	}
}

/**
 * The run's answer (CLI-P43): the headless main agent's printed answer, else, for a `--agent` worker, the replies of
 * the `turn_end` frames it streamed. A `--agent` turn with no reply keeps its last text, which its text mode prints.
 */
function settledAnswer(seen: SeenFrames): string {
	const main = mainRunNote.answer?.();
	if (main !== undefined) return main;
	if (localAnswer !== undefined) return localAnswer;
	if (agentAnswer !== undefined) return agentAnswer;
	const answer = turnAnswer(seen.answerEntries);
	return answer.text.length > 0 ? answer.text : answer.narration;
}

/** What the headless main agent tells a v2 writer directly: facts no v1 frame carries. */
interface MainRunNoteV2 {
	runId?: string;
	parentSessionId?: string;
	usage?: RunUsageV2;
	sessionReadyMs?: number;
	/** Routes the run can reach whose cost `--max-cost-usd` cannot bound. */
	unpricedRoutes?: string[];
	/** `safety.limits.sessionCostUsd` as the run read it (0 is no ceiling), for a session-ceiling refusal's basis. */
	sessionCeilingUsd?: number;
	/** The answer text mode prints, from the headless main agent's own turn entries (CLI-P43). */
	answer?: () => string;
	/** Whether the settled main run's terminal text answer is final or partial (output token limit). */
	answerState?: RunResultOutput["state"];
	/** The main agent's own tool calls, refused calls and written paths once its turn settled. */
	tools?: { calls: number; refused: number; writes: number };
	/** The final resolved route (`connection`, `model`), preferred over the session header fallback when present. */
	route?: { connection?: string; model?: string };
	/** Scripted answers from `--answers`: matched answers in order, followed by any unused rules (`unused: true`). */
	scriptedAnswers?: RecordedScriptedAnswer[];
}

/** SPEC 6.6/6.8: what `--output-schema` settled; absent for a run without the flag. */
interface StructuredNoteV2 {
	enforcedBy: "host" | "host+provider";
	/** The validated object, only for an answer that matched. */
	structured?: Record<string, unknown>;
	/** The JSON text that matched, which `-o` holds. */
	json?: string;
	/** The validator's errors for an answer that still did not match. */
	errors?: string[];
}

let structuredNote: StructuredNoteV2 | undefined;

/** Hand the v2 writer the structured-output verdict (main or `--agent`); a no-op shape for runs without the flag. */
export function noteStructuredV2(note: StructuredNoteV2): void {
	structuredNote = note;
}

let v2Started: number | null = null;
let v2StreamJson = false;
/** CLI-8: rewrites a stream-json frame's tool-call ids to PanCode's; null outside a stream-json run. */
let toolCallIds: ((frame: object) => object) | null = null;
/** Steer frames read before the session frame went out; null once it has. */
let heldSteer: string[] | null = null;
let textSummary = false;

/** A text main run (the default format) asks for one stderr summary line once it settles. */
export function requestRunTextSummary(): void {
	textSummary = true;
}

export function runTextSummaryRequested(): boolean {
	return textSummary;
}
let mainRunNote: MainRunNoteV2 = {};
/** CLI-5: dispatched failures a later dispatch of the same task delivered, for the envelope's `dispatch.superseded`. */
let supersededRuns: RunDispatchedRunV2[] = [];

/** Every run the main agent dispatched, for the envelope's `dispatch.runs` (row 164); `--agent` lists its receipt instead. */
let dispatchedRuns: RunDispatchedRunV2[] = [];

function dispatchedRunV2(
	run: RunJsonDispatchedRunOutcome,
	envelopes: ReadonlyMap<string, SettledRunEnvelope> = new Map(),
	usage: ReadonlyMap<string, RunCallUsage> = new Map(),
): RunDispatchedRunV2 {
	const envelope = envelopes.get(run.runId);
	const runUsage = usage.get(run.runId);
	return {
		runId: run.runId,
		agentId: run.agentId,
		...(run.outcome !== null ? { outcome: run.outcome } : {}),
		...(run.outcomeCode !== null ? { outcomeCode: run.outcomeCode } : {}),
		...(run.outcomeDetail !== null ? { outcomeDetail: run.outcomeDetail } : {}),
		...(run.route !== undefined ? { route: run.route } : {}),
		...(run.routeWarning !== undefined ? { routeWarning: run.routeWarning } : {}),
		...(envelope !== undefined ? { safety: { envelope } } : {}),
		...(runUsage !== undefined ? { usage: runUsage } : {}),
	};
}

function dispatchedRunUsage(run: RunDispatchedRunV2, request: RunResultV2Request): RunDispatchedRunV2 {
	if (run.usage === undefined || request.fullUsage === true || !("callIds" in run.usage)) return run;
	return { ...run, usage: compactScopeUsage(run.usage) };
}

/** Hand the v2 writer the superseded dispatched failures; a no-op in text mode. */
export function noteDispatchSupersededV2(runs: ReadonlyArray<RunJsonDispatchedRunOutcome>): void {
	if (v2Started === null) return;
	supersededRuns = runs.map((run) => dispatchedRunV2(run));
}

/**
 * Hand the v2 writer every run the main agent dispatched, as they settled, each with the sealed envelope its journal
 * recorded (M-18) and its own calls' usage; a no-op in text mode.
 */
export function noteDispatchRunsV2(
	runs: ReadonlyArray<RunJsonDispatchedRunOutcome>,
	envelopes: ReadonlyMap<string, SettledRunEnvelope> = new Map(),
	usage: ReadonlyMap<string, RunCallUsage> = new Map(),
): void {
	if (v2Started === null) return;
	dispatchedRuns = runs.map((run) => dispatchedRunV2(run, envelopes, usage));
}
/** `--dry-run`: the plan the v2 envelope carries with outcome `previewed` (CLI-L4). */
let runPlan: Readonly<Record<string, unknown>> | undefined;

/** Hand the v2 writer a `--dry-run` plan; a no-op in text mode. */
export function noteRunPlan(plan: object): void {
	if (v2Started !== null) runPlan = { ...plan };
}

/**
 * The settled main run's completion (fleet design 4.3): the state the agent declared through `finish`, or `unknown`
 * with `declared: false` when it declared none. Absent until a main run settles.
 */
let runCompletion: RunCompletionV2 | undefined;

/** The settled main run hands over its completion; the envelope carries it and `--exit-code` reads it. */
export function noteRunCompletion(completion: RunCompletionV2): void {
	runCompletion = completion;
}

/** A `run --agent` run's completion from its sealed receipt (CLI-P58); the envelope carries it, `--exit-code` does not read it. */
let agentCompletion: RunCompletionV2 | undefined;

/** A settled `run --agent` run's answer in words (row 362); its sealed report stays on the receipt. */
let agentAnswer: string | undefined;

/** An answer PanCode gave with no model turn: a display-only template or an extension command. */
let localAnswer: string | undefined;

/**
 * Write an answer PanCode gave locally the way the run's format writes an
 * answer: text mode prints it (and `-o` holds it), and schema v2 carries it as
 * `result.text` (WTF-P F08).
 */
export function writeLocalAnswer(text: string): void {
	if (v2Started !== null) localAnswer = text;
	else {
		process.stdout.write(`${text}\n`);
		noteTextAnswer(text);
	}
}

/** The settled `run --agent` run hands over the answer text mode prints; a no-op in text mode. */
export function noteAgentAnswer(text: string): void {
	if (v2Started !== null) agentAnswer = text;
}

/** The settled `run --agent` run hands over its completion; a no-op in text mode. */
export function noteAgentRunCompletion(completion: RunCompletionV2): void {
	if (v2Started !== null) agentCompletion = completion;
}

/**
 * `run --exit-code` (SPEC C19, ruling 7): a run that ended 0 whose completion state (the host's assessment) is
 * `partly_done` or `not_done` exits 1; `done` and an undeclared run keep 0. Every other exit is unchanged, and without
 * the flag the exit is the run's own.
 */
export function completionExitCode(code: number, exitCodeFlag: boolean): number {
	const unfinished = runCompletion?.state === "partly_done" || runCompletion?.state === "not_done";
	return exitCodeFlag && code === 0 && unfinished ? 1 : code;
}

/**
 * SPEC 6.9 `limits`: what was requested and what is enforced. Every accepted limit is enforced, because one
 * this build cannot enforce is refused at preflight. Undefined when no limit was given.
 */
export function runLimitsV2(
	requested: RunLimitsV2["requested"] | undefined,
	usage?: RunUsageV2,
	unpricedRoutes?: ReadonlyArray<string>,
): RunLimitsV2 | undefined {
	if (requested === undefined || Object.keys(requested).length === 0) return undefined;
	const spend = (usage?.total ?? usage?.main)?.sums.usd.coverage.unknown ?? 0;
	return {
		requested: { ...requested },
		enforced: Object.keys(requested),
		...(requested.maxCostUsd !== undefined
			? { cost: { overshootPossible: true, unpricedCalls: spend, unpricedRoutes: [...(unpricedRoutes ?? [])] } }
			: {}),
	};
}

/** True while a `--output-format json|stream-json` run is being written, so text mode pays for nothing v2 reads. */
export function runResultV2Active(): boolean {
	return v2Started !== null;
}

/** Hand the v2 writer the run id, the folded usage or the moment the session was ready; a no-op in text mode. */
export function noteMainRunV2(
	note: Omit<MainRunNoteV2, "sessionReadyMs" | "scriptedAnswers"> & {
		sessionReady?: true;
		scriptedAnswers?: ReadonlyArray<RecordedScriptedAnswer>;
	},
): void {
	if (v2Started === null) return;
	if (note.route !== undefined) mainRunNote.route = { ...note.route };
	if (note.answer !== undefined) mainRunNote.answer = note.answer;
	if (note.answerState !== undefined) mainRunNote.answerState = note.answerState;
	if (note.tools !== undefined) mainRunNote.tools = { ...note.tools };
	if (note.scriptedAnswers !== undefined) mainRunNote.scriptedAnswers = [...note.scriptedAnswers];
	if (note.unpricedRoutes !== undefined) mainRunNote.unpricedRoutes = [...note.unpricedRoutes];
	if (note.sessionCeilingUsd !== undefined) mainRunNote.sessionCeilingUsd = note.sessionCeilingUsd;
	if (note.runId !== undefined) mainRunNote.runId = note.runId;
	if (note.parentSessionId !== undefined) mainRunNote.parentSessionId = note.parentSessionId;
	if (note.usage !== undefined) mainRunNote.usage = note.usage;
	if (note.sessionReady === true && mainRunNote.sessionReadyMs === undefined)
		mainRunNote.sessionReadyMs = Math.round(performance.now() - v2Started);
}

/** One steer frame per channel line the reader took, written only under `--output-format stream-json`. */
export function noteSteerV2(line: number, status: RunSteerFrameV2["status"], reason?: string): void {
	if (!v2StreamJson || isStdoutDead()) return;
	const frame: RunSteerFrameV2 = { type: "steer", line, status, ...(reason !== undefined ? { reason } : {}) };
	// The session frame is always first: a line read before it waits for it.
	if (heldSteer !== null) heldSteer.push(serializeJsonLine(frame));
	else writeRawStdout(serializeJsonLine(frame));
}

/** A `run --output-format json|stream-json` request, as far as the v2 writer needs it. */
interface RunResultV2Request {
	format: "json" | "stream-json";
	mode: "main" | "agent";
	agentId?: string;
	verify: ReadonlyArray<string>;
	outputLastMessage?: string;
	cwd?: string;
	timeoutSeconds?: number;
	/** The limits the run was given (SPEC 6.9); the envelope carries them as `limits` when any is set. */
	limits?: RunLimitsV2["requested"];
	/** `--exit-code` (SPEC C19): a completion assessed `partly_done` or `not_done` exits 1. */
	exitCode?: true;
	/** `--full-usage`: each usage scope as the read model folded it, in place of the compact form (R2-F21). */
	fullUsage?: true;
	/** `--idempotency-key` (#106): keeps the envelope before it is written, or answers from the earlier run. */
	keyed?: KeyedRun;
}

/** What the v1 frames told the v2 writer; the run itself still speaks v1 underneath. */
interface SeenFrames {
	session?: { id?: string; connection?: string; model?: string; runId?: string };
	/** The final user turn's settled assistant messages and citation checks, which give the answer (CLI-P43). */
	answerEntries: TurnAnswerEntry[];
	runEnd?: RunJsonRunEndFrame;
	verify?: RunJsonVerifyResult[];
	live: RunJsonDispatchedRunOutcome[];
	undelivered: RunJsonDispatchedRunOutcome[];
	receipt?: RunResult;
	failedChecks?: string[];
	verdict?: string;
	/** A failed `run --agent` run's reason its assignment ran no further attempt, from the result frame (row 371). */
	notRetried?: string;
	/** Milliseconds from the run's start to the loop's first `agent_start` and first streamed delta, as written. */
	firstRequestMs?: number;
	firstTokenMs?: number;
	/** The last assistant message ended in the provider's error (not a harness stop): SPEC 6.5 row 8 `provider_error`. */
	providerError?: boolean;
}

const LIMIT_CODES: ReadonlyArray<RunCauseCode> = [
	"session_cost_ceiling",
	"max_cost_usd",
	"autonomous_cap",
	"max_requests",
	"max_tool_calls",
];
const WORK_CODES: ReadonlyArray<RunCauseCode> = [
	"model_unavailable",
	"served_model_mismatch",
	"provider_error",
	"context_overflow",
	"no_answer",
	"missing_output",
	"output_limit",
	"noop",
	"limitation",
];

/** Read one v1 frame into `seen` and return what a v2 stream writes in its place; null withholds it. */
function projectV1Frame(frame: RunJsonFrame, seen: SeenFrames, format: RunResultV2Request["format"]): object | null {
	const sinceStart = v2Started === null ? undefined : Math.round(performance.now() - v2Started);
	if (frame.type === "agent_start" && seen.firstRequestMs === undefined && sinceStart !== undefined)
		seen.firstRequestMs = sinceStart;
	if ((frame.type === "text_delta" || frame.type === "thinking_delta") && seen.firstTokenMs === undefined)
		if (sinceStart !== undefined) seen.firstTokenMs = sinceStart;
	switch (frame.type) {
		case "session": {
			const header = frame as { id?: string | null; connection?: string | null; model?: string | null; runId?: string };
			seen.session = {
				...(typeof header.id === "string" ? { id: header.id } : {}),
				...(typeof header.connection === "string" ? { connection: header.connection } : {}),
				...(typeof header.model === "string" ? { model: header.model } : {}),
				...(header.runId !== undefined ? { runId: header.runId } : {}),
			};
			if (format === "json") return null;
			// v2 never sends null: a pending session has no `id` key at all.
			const rewritten: Record<string, unknown> = { ...frame, schemaVersion: RUN_RESULT_SCHEMA_VERSION };
			for (const [key, value] of Object.entries(rewritten)) if (value === null) delete rewritten[key];
			const held = heldSteer;
			// writeFrame writes the returned session frame synchronously; held steer frames follow it, and a frame noted
			// before they go out joins them, so a line's frames keep their order.
			if (held !== null)
				queueMicrotask(() => {
					if (heldSteer !== held) return;
					heldSteer = null;
					if (held.length > 0 && !isStdoutDead()) writeRawStdout(held.join(""));
				});
			return rewritten;
		}
		case "turn_end": {
			const message = (frame as { message?: { role?: unknown } }).message;
			if (message?.role === "assistant") seen.answerEntries.push({ kind: "message", message });
			break;
		}
		case "notice": {
			const text = (frame as { text?: unknown }).text;
			if (typeof text === "string" && text.startsWith(CITATION_CHECK_PREFIX))
				seen.answerEntries.push({ kind: "citation_check" });
			break;
		}
		case "verify":
			seen.verify = (frame as RunJsonVerifyFrame).checks;
			break;
		case "dispatch_settlement": {
			const settlement = frame as RunJsonDispatchSettlementFrame;
			seen.live = settlement.live;
			seen.undelivered = settlement.undelivered;
			break;
		}
		case "run_end":
			seen.runEnd = frame as RunJsonRunEndFrame;
			return null;
		case "message_end": {
			const message = (
				frame as {
					message?: {
						role?: string;
						stopReason?: unknown;
						harnessStopped?: unknown;
						failure?: { stage?: unknown; invoked?: unknown };
					};
				}
			).message;
			// A harness stop (a repetition guard, or the context guard's `failure.stage` "harness") or a pre-send
			// local/admission refusal (`invoked === false` or `stage === "admission"`) is not the provider's (FX-22).
			if (message?.role === "assistant")
				seen.providerError =
					message.stopReason === "error" &&
					message.harnessStopped !== true &&
					message.failure?.stage !== "harness" &&
					message.failure?.stage !== "admission" &&
					message.failure?.invoked !== false;
			// A user message starts the turn whose replies are the answer, unless it delivers a citation check (CLI-P43).
			if (message?.role === "user" && seen.answerEntries.at(-1)?.kind !== "citation_check") seen.answerEntries = [];
			break;
		}
		case "result": {
			const result = frame as RunJsonResultFrame;
			seen.receipt = result.result;
			if (result.verdict !== undefined) seen.verdict = result.verdict;
			if (result.failedChecks !== undefined) seen.failedChecks = result.failedChecks;
			if (result.notRetried !== undefined) seen.notRetried = result.notRetried;
			return null;
		}
	}
	return format === "json" ? null : (toolCallIds?.(frame) ?? frame);
}

/**
 * A budget ceiling's refusal in fields: the limit it applied, this run's route-price spend from the folded usage, the
 * calls and routes that spend could not price, and the knob that moves the limit. The ceiling's own prose stays the
 * cause's `message`; nothing here is read back from it.
 */
function budgetRefusal(run: boolean, request: RunResultV2Request): RunBudgetRefusalV2 {
	const usage = mainRunNote.usage?.total ?? mainRunNote.usage?.main;
	const ceiling = mainRunNote.sessionCeilingUsd;
	return {
		reason: run ? "run_cost_ceiling" : "session_cost_ceiling",
		basis: {
			metric: "route-price-usd",
			scope: run ? "run" : "session",
			limitUsd: run ? (request.limits?.maxCostUsd ?? null) : ceiling !== undefined && ceiling > 0 ? ceiling : null,
			runSpent: usage?.sums.usd ?? null,
		},
		unknowns: {
			unpricedCalls: usage?.sums.usd.coverage.unknown ?? 0,
			unpricedRoutes: mainRunNote.unpricedRoutes?.length ?? 0,
		},
		remedy: run ? { flag: "--max-cost-usd" } : { setting: "safety.limits.sessionCostUsd" },
	};
}

/** A failed worker receipt's own failure words. */
function workerFailureText(receipt: RunResult | undefined): string | undefined {
	if (receipt === undefined || receipt.outcome === "succeeded") return undefined;
	const text = (receipt.failureMessage ?? (receipt.outcomeDetail ?? "").replace(/^[a-z_]+; /u, "")).trim();
	return text.length > 0 ? text : undefined;
}

/**
 * The facts behind a run's exit, read from the exit code the run returned and the frames it wrote. Under v2 a
 * `--agent` worker that started (a receipt exists) and exited 2 is a failed run, not a refused one.
 */
function exitFacts(code: number, seen: SeenFrames, state: RunFailureState, request: RunResultV2Request): RunExitFact[] {
	const text = seen.runEnd?.error ?? state.diagnostic;
	const hasMessage = text !== undefined && text.length > 0;
	const message = hasMessage ? { message: text } : {};
	const detail = seen.runEnd?.outcomeDetail ?? seen.receipt?.outcomeDetail ?? undefined;
	const causeCode = seen.runEnd?.causeCode;
	// A worker that started and failed names its cause: the sealed receipt's detail when nothing else was said (M9).
	const receiptDetail = seen.receipt?.outcome !== "succeeded" ? (seen.receipt?.outcomeDetail ?? undefined) : undefined;
	const workerMessage =
		hasMessage || receiptDetail === undefined || receiptDetail.length === 0 ? message : { message: receiptDetail };
	const signal = signalForExitCode(code);
	if (signal !== null) return [{ code: "interrupted", signal, ...message }];
	// The read-streak decision gate ended the run (X7); its exit code is the cause's own, whatever it is set to.
	if ((causeCode ?? detail) === "exploration_stalled") return [{ code: "exploration_stalled", ...message }];
	// An exit no row names keeps its code; run_failed carries what was said about it.
	const unnamed: RunExitFact[] = [
		{ code: "forced_exit", exitCode: code },
		{ code: "run_failed", ...message },
	];
	switch (code) {
		case 0:
			return completionExitCode(code, request.exitCode === true) === 1 ? [{ code: "incomplete" }] : [];
		case 124:
			return [
				{
					code: "deadline",
					...(request.timeoutSeconds !== undefined ? { seconds: request.timeoutSeconds } : {}),
					...message,
				},
			];
		case 141:
			return [{ code: "reader_closed" }];
		case 2: {
			if (request.mode === "agent" && seen.receipt !== undefined)
				return [{ code: "worker_failed", exitCode: 2, ...workerMessage }];
			const refusal = startRefusalCause(state.refusal);
			return [{ code: refusal.code, ...(refusal.message !== undefined ? { message: refusal.message } : message) }];
		}
		case 5:
			return [{ code: "unscripted", ...message }];
		case 3: {
			const code = causeCode === "judge_streak" || detail === "judge_streak" ? "judge_streak" : "permission_required";
			// A worker's refusal limit names each refused command in its receipt; the cause carries those words (fleet finding 6).
			const refused = !hasMessage && request.mode === "agent" ? workerFailureText(seen.receipt) : undefined;
			return [{ code, ...(refused !== undefined ? { message: refused } : message) }];
		}
		case 4: {
			const limit = LIMIT_CODES.find((entry) => entry === (causeCode ?? detail));
			if (limit !== undefined) {
				// A run cap's refusal names its numbers: "(limit N, observed M)".
				const counts = /\(limit (\d+), observed (\d+)\)/.exec(text ?? "");
				const payload = counts ? { limit: Number(counts[1]), observed: Number(counts[2]) } : {};
				return [{ code: limit, ...payload, ...message }];
			}
			if (text?.startsWith("budget_ceiling:")) {
				const run = /--max-cost-usd/.test(text);
				return [{ code: run ? "max_cost_usd" : "session_cost_ceiling", refusal: budgetRefusal(run, request), ...message }];
			}
			return unnamed;
		}
		case 1: {
			// SPEC 6.8: the answer did not match --output-schema; for --agent this outranks the worker's own exit.
			if (structuredNote?.errors !== undefined && (detail === "schema_mismatch" || request.mode === "agent"))
				return [{ code: "schema_mismatch", errors: structuredNote.errors, ...message }];
			// `--fail-on-verify` (SPEC 6.10) ranks above a sealed verdict: the failed checks are what that verdict judged.
			if (detail === "verify_failed") {
				const checks = (seen.verify ?? []).filter((check) => !check.passed).map((check) => check.command);
				return [{ code: "verify_failed", checks, ...message }];
			}
			// A run that settled succeeded with its assurance compromised exits 1 by design; it names why (fleet design 4.8).
			const compromised = request.mode === "agent" && seen.receipt !== undefined ? compromisedSuccess(seen.receipt) : null;
			if (compromised !== null)
				return [{ code: "verdict_failed", failedChecks: compromised.failedChecks, message: compromised.message }];
			if (seen.verdict === "fail" || (seen.failedChecks?.length ?? 0) > 0)
				return [{ code: "verdict_failed", failedChecks: seen.failedChecks ?? [], ...message }];
			const work = WORK_CODES.find((entry) => entry === detail);
			if (work !== undefined) return [{ code: work, ...message }];
			// SPEC 6.5 row 8: the provider's error ended the run; a harness stop or admission refusal stays run_failed.
			if (detail === undefined && request.mode === "main" && seen.providerError === true)
				return [{ code: "provider_error", ...message }];
			// `fleet cancel` stopped the worker: its receipt sealed canceled with the operator's reason (fleet finding 11).
			if (request.mode === "agent" && seen.receipt?.outcome === "canceled")
				return [{ code: "canceled", ...workerMessage }];
			if (request.mode === "agent" && seen.receipt !== undefined)
				return [{ code: "worker_failed", exitCode: 1, ...workerMessage }];
			return [{ code: "run_failed", ...message }];
		}
		default:
			return unnamed;
	}
}

/**
 * Terminal text answer delivery for a main-agent `run_end` envelope, independent of `completion` and `verify`:
 * `"delivered"` only on exit 0 + succeeded + final + nonblank wire text; `"truncated"` when the output token limit
 * stopped generation (`answerState === "partial"`) with nonblank wire text; `"none"` in every other case.
 */
function mainAnswerDelivery(
	exitCode: number,
	outcome: RunResultEnvelopeV2["outcome"],
	answerState: RunResultOutput["state"] | undefined,
	text: string,
): RunAnswerDelivery {
	if (text.trim().length === 0) return "none";
	if (answerState === "partial" && outcome === "failed") return "truncated";
	if (exitCode === 0 && outcome === "succeeded" && answerState === "final") return "delivered";
	return "none";
}

/**
 * `run --output-format json|stream-json`: the run speaks v1 underneath; its frames cross a projector that keeps the
 * stream-json event frames, rewrites the session header to schema v2 and withholds v1's closing frames, and the run
 * ends with one v2 envelope whose exit code comes from `resolveRunExit`. `json` writes only the envelope.
 */
export async function withRunResultV2(request: RunResultV2Request, run: () => Promise<number>): Promise<number> {
	const state: RunFailureState = { pending: true };
	const started = performance.now();
	const startedAt = new Date().toISOString();
	const seen: SeenFrames = { answerEntries: [], live: [], undelivered: [] };
	let written = false;
	let outputTarget: string | undefined;
	const envelopeLines = (code: number, extra: RunExitFact[] = []): { lines: string; exitCode: number } => {
		const skipReason = code === 124 ? "deadline" : signalForExitCode(code) !== null ? "interrupted" : "turn_failed";
		const resolution = resolveRunExit([...exitFacts(code, seen, state, request), ...extra], {
			displayed: localAnswer !== undefined,
		});
		const previewed = runPlan !== undefined && resolution.causes.length === 0;
		const keepStructured =
			resolution.exitCode === 0 || (resolution.causes.length === 1 && resolution.causes[0]?.code === "incomplete");
		const session = seen.session;
		const runId = mainRunNote.runId ?? session?.runId ?? seen.receipt?.runId;
		const usage = mainRunNote.usage;
		const outcome: RunResultEnvelopeV2["outcome"] = previewed ? "previewed" : resolution.outcome;
		const text = settledAnswer(seen);
		const answerDelivery =
			request.mode === "main"
				? mainAnswerDelivery(resolution.exitCode, outcome, mainRunNote.answerState, text)
				: undefined;
		const route =
			mainRunNote.route !== undefined
				? { ...mainRunNote.route }
				: session?.connection !== undefined || session?.model !== undefined
					? {
							...(session.connection !== undefined ? { connection: session.connection } : {}),
							...(session.model !== undefined ? { model: session.model } : {}),
						}
					: undefined;
		const timings = {
			...(mainRunNote.sessionReadyMs !== undefined ? { sessionReadyMs: mainRunNote.sessionReadyMs } : {}),
			...(seen.firstRequestMs !== undefined ? { firstRequestMs: seen.firstRequestMs } : {}),
			...(seen.firstTokenMs !== undefined ? { firstTokenMs: seen.firstTokenMs } : {}),
		};
		const limits = runLimitsV2(request.limits, usage, mainRunNote.unpricedRoutes);
		const envelope: RunResultEnvelopeV2 = {
			type: "run_end",
			schemaVersion: RUN_RESULT_SCHEMA_VERSION,
			mode: request.mode,
			...(runId !== undefined ? { runId } : {}),
			...(session?.id !== undefined ? { sessionId: session.id } : {}),
			...(mainRunNote.parentSessionId !== undefined && mainRunNote.parentSessionId !== session?.id
				? { parentSessionId: mainRunNote.parentSessionId }
				: {}),
			...(request.agentId !== undefined ? { agentId: request.agentId } : {}),
			pid: process.pid,
			cwd: process.cwd(),
			pancodeVersion: readPancodeVersion(),
			startedAt,
			endedAt: new Date().toISOString(),
			durationMs: Math.max(0, Math.round(performance.now() - started)),
			exitCode: resolution.exitCode,
			outcome,
			...(resolution.causes[0] !== undefined ? { outcomeDetail: resolution.causes[0].code } : {}),
			causes: resolution.causes,
			...(seen.notRetried !== undefined ? { notRetried: seen.notRetried } : {}),
			...(runCompletion !== undefined
				? { completion: runCompletion }
				: agentCompletion !== undefined
					? { completion: agentCompletion }
					: {}),
			...(answerDelivery !== undefined ? { answerDelivery } : {}),
			result: {
				text,
				artifacts: [],
				...(structuredNote?.structured !== undefined && keepStructured ? { structured: structuredNote.structured } : {}),
				...(structuredNote !== undefined ? { enforcedBy: structuredNote.enforcedBy } : {}),
			},
			...(route !== undefined ? { route } : {}),
			...(usage !== undefined ? { usage: request.fullUsage === true ? usage : compactRunUsage(usage) } : {}),
			...(mainRunNote.tools !== undefined ? { tools: mainRunNote.tools } : {}),
			...(seen.runEnd?.safety !== undefined
				? {
						safety: {
							decisions: {
								allowed: seen.runEnd.safety.decisions.allowed,
								blocked: seen.runEnd.safety.decisions.blocked,
								guardBlocked: seen.runEnd.safety.decisions.guardBlocked ?? 0,
								permissionRequested: seen.runEnd.safety.decisions.permissionRequested,
							},
							blockedAttempts: [...seen.runEnd.safety.blockedAttempts],
							...(seen.runEnd.safety.judgeAllowedAttempts?.length
								? { judgeAllowedAttempts: [...seen.runEnd.safety.judgeAllowedAttempts] }
								: {}),
						},
					}
				: {}),
			verify: { requested: request.verify.length, checks: verifyChecksV2(request.verify, seen.verify, skipReason) },
			dispatch: {
				runs: seen.receipt !== undefined ? [seen.receipt] : dispatchedRuns.map((run) => dispatchedRunUsage(run, request)),
				live: seen.live,
				undelivered: seen.undelivered,
				...(supersededRuns.length > 0 ? { superseded: supersededRuns } : {}),
			},
			timings,
			...(limits !== undefined ? { limits } : {}),
			...(mainRunNote.scriptedAnswers !== undefined && mainRunNote.scriptedAnswers.length > 0
				? { scriptedAnswers: [...mainRunNote.scriptedAnswers] }
				: {}),
			...(previewed && runPlan !== undefined ? { plan: runPlan } : {}),
		};
		const pending =
			request.format === "stream-json" && session === undefined && !previewed
				? serializeJsonLine({
						type: "session",
						schemaVersion: RUN_RESULT_SCHEMA_VERSION,
						mode: request.mode,
						pending: true,
						timestamp: startedAt,
						cwd: process.cwd(),
					})
				: "";
		return { lines: pending + (heldSteer ?? []).join("") + serializeJsonLine(envelope), exitCode: resolution.exitCode };
	};
	// `-o` is written once, by temp file and rename, only for a run that ends exit 0; any other end leaves no file.
	let outputSettled = false;
	const writeOutputTarget = (code: number): RunExitFact[] => {
		if (outputTarget === undefined || outputSettled || code !== 0) return [];
		outputSettled = true;
		// With --output-schema the file holds the validated JSON, the same bytes text mode prints (SPEC 6.8).
		return writeOutputFile(outputTarget, `${structuredNote?.json ?? settledAnswer(seen)}\n`)
			? []
			: [{ code: "output_write_failed", path: outputTarget }];
	};
	const buildEnvelope = (code: number): { lines: string; exitCode: number } => {
		if (request.keyed?.repeated !== undefined) return request.keyed.repeated;
		const out = envelopeLines(code, writeOutputTarget(completionExitCode(code, request.exitCode === true)));
		request.keyed?.store(out.lines);
		return out;
	};
	// A coordinated shutdown calls process.exit, which cannot await a flush or reach finish(): a successful run that
	// ends that way still writes `-o` here. `--exit-code` decides success on this path too, and the process exits
	// with the envelope's code whenever that differs (an unfinished completion, or a failed write).
	const onExit = (exitCode: number): void => {
		const out = buildEnvelope(exitCode);
		if (out.exitCode !== exitCode) process.exitCode = out.exitCode;
		if (written || isStdoutDead()) return;
		written = true;
		// Queued stream frames a slow reader never took leave a half-written line, so the result starts on its own.
		const failed = writeStdoutAtExit(process.stdout.writableLength > 0 ? `\n${out.lines}` : out.lines);
		if (failed !== null && out.exitCode === 0) process.exitCode = failed;
	};
	const finish = async (code: number): Promise<number> => {
		// `-o` is written only on success, and `--exit-code` decides success, so the mapping comes first.
		const out = buildEnvelope(code);
		if (!written && !isStdoutDead()) {
			written = true;
			writeRawStdout(out.lines);
			await flushRawStdout();
		}
		return out.exitCode;
	};
	return runFailureState.run(state, async () => {
		try {
			v2Started = started;
			v2StreamJson = request.format === "stream-json";
			toolCallIds = v2StreamJson ? createToolCallIdMinter() : null;
			heldSteer = [];
			mainRunNote = {};
			supersededRuns = [];
			dispatchedRuns = [];
			structuredNote = undefined;
			runPlan = undefined;
			runCompletion = undefined;
			agentCompletion = undefined;
			agentAnswer = undefined;
			localAnswer = undefined;
			if (request.outputLastMessage !== undefined) {
				const resolved = resolveRunPath(request.outputLastMessage, request.cwd);
				if (!prepareOutputTarget(resolved)) return await finish(2);
				outputTarget = resolved;
			}
			setFrameProjector((frame) => projectV1Frame(frame, seen, request.format));
			process.once("exit", onExit);
			return await finish(await run());
		} catch (error) {
			state.diagnostic = redactUrlCredentials(error instanceof Error ? error.message : String(error));
			await finish(1);
			throw error;
		} finally {
			process.off("exit", onExit);
			setFrameProjector(null);
			v2Started = null;
			v2StreamJson = false;
			toolCallIds = null;
			heldSteer = null;
			mainRunNote = {};
			supersededRuns = [];
			dispatchedRuns = [];
			structuredNote = undefined;
			runPlan = undefined;
			runCompletion = undefined;
			agentCompletion = undefined;
			agentAnswer = undefined;
			localAnswer = undefined;
		}
	});
}
