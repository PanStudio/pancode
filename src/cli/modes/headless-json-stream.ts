// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AgentMessage } from "../../engine/types.js";
import type { ChatLoop } from "../../session-control/chat-loop.js";
import type { RecordedScriptedAnswer } from "../run-answers.js";
import { noteMainRunV2 } from "../run-failure.js";
import {
	type HeadlessStoredAnswer,
	type HeadlessTerminalOutcome,
	headlessSafetySummary,
	SEGMENT_USAGE_WAIT_MS,
} from "./headless-run-record.js";
import type { HeadlessMainAgentOptions, HeadlessMainAgentRunStats } from "./headless-run-types.js";
import { failedWrites, toolTotals, writtenPaths } from "./headless-run-verdict.js";
import { writeFrame } from "./jsonl.js";
import type { RunJsonMainFrame, RunJsonMainSessionFrame, RunJsonVerifyResult } from "./run-json-schema.js";
import { RUN_JSON_SCHEMA_VERSION } from "./run-json-schema.js";

type QueuedHeadlessFrame = RunJsonMainFrame | RunJsonMainSessionFrame | (() => Promise<RunJsonMainFrame>);

interface HeadlessJsonStream {
	queueFrame(frame: QueuedHeadlessFrame): void;
	segmentFrame(frame: RunJsonMainFrame, messages: ReadonlyArray<AgentMessage>): QueuedHeadlessFrame;
	writeMainFrame(frame: QueuedHeadlessFrame): void;
	writeJsonHeader(allowFallback: boolean, allowPending?: boolean): void;
	writeVerifyFrame(checks: RunJsonVerifyResult[] | null): void;
	writeRunEnd(terminal: HeadlessTerminalOutcome, answerState?: HeadlessStoredAnswer["state"]): void;
	flushFrames(): Promise<void>;
}

export function createHeadlessJsonStream(params: {
	mode: "text" | "json";
	startedAt: string;
	options: HeadlessMainAgentOptions;
	chat: ChatLoop;
	runStats: HeadlessMainAgentRunStats;
}): HeadlessJsonStream {
	const { mode, startedAt, options, chat, runStats } = params;
	// Every `--json` frame reaches stdout through this one chain, in the order it was queued. An agent_end frame waits
	// in it for the read model's account of its segment, so nothing behind it can overtake it (#434).
	let frameChain: Promise<void> = Promise.resolve();
	const queueFrame = (frame: QueuedHeadlessFrame): void => {
		frameChain = frameChain.then(async () => {
			try {
				writeFrame(typeof frame === "function" ? await frame() : frame);
			} catch (error) {
				process.stderr.write(
					`pancode run: json frame write failed: ${error instanceof Error ? error.message : String(error)}\n`,
				);
			}
		});
	};
	const segmentFrame = (frame: RunJsonMainFrame, messages: ReadonlyArray<AgentMessage>): QueuedHeadlessFrame => {
		const read = options.segmentUsage;
		if (frame.type !== "agent_end" || read === undefined) return frame;
		return async () => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			// A journal that cannot flush still lets the stream finish, with the message fold's account (#434).
			const timeout = new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), SEGMENT_USAGE_WAIT_MS);
			});
			try {
				const usage = await Promise.race([read(messages), timeout]).catch(() => null);
				return usage ? { ...frame, usage } : frame;
			} finally {
				clearTimeout(timer);
			}
		};
	};

	// A step pipeline the run left unfinished keeps the outcome and says so here (bt-15).
	const stepPipelineField = () => {
		const stepPipeline = chat.stepPipeline?.() ?? null;
		return stepPipeline === null ? {} : { stepPipeline };
	};
	// The host's verdict, which the JSON stream's run_end carries (S-51).
	const scriptedAnswersList = (): RecordedScriptedAnswer[] =>
		options.answers === undefined ? [] : [...options.answers.answered(), ...options.answers.unused()];
	const scriptedAnswersField = () => {
		const entries = scriptedAnswersList();
		return entries.length > 0 ? { scriptedAnswers: entries } : {};
	};
	const runVerdict = (terminal: HeadlessTerminalOutcome, endedAt: string) => ({
		startedAt,
		endedAt,
		exitCode: terminal.exitCode,
		...(terminal.failureMessage !== null ? { error: terminal.failureMessage } : {}),
		outcome: terminal.outcome,
		...(terminal.outcomeDetail !== undefined ? { outcomeDetail: terminal.outcomeDetail } : {}),
		...(terminal.causeCode !== undefined ? { causeCode: terminal.causeCode } : {}),
		...stepPipelineField(),
		...scriptedAnswersField(),
		safety: headlessSafetySummary(runStats),
	});

	// Fresh sessions acquire their identity during submit, after admission notices
	// can arrive. Keep those frames behind their header.
	const pendingJsonFrames: QueuedHeadlessFrame[] = [];
	let jsonHeaderWritten = false;
	const writeMainFrame = (frame: QueuedHeadlessFrame): void => {
		if (!jsonHeaderWritten) pendingJsonFrames.push(frame);
		else queueFrame(frame);
	};
	const writeJsonHeader = (allowFallback: boolean, allowPending = false): void => {
		if (jsonHeaderWritten) return;
		const header = options.getSessionHeader?.();
		if (header !== undefined && header !== null) {
			queueFrame(header);
		} else {
			if (!allowFallback) return;
			const sessionId = chat.getSessionId();
			if (sessionId === null) {
				if (!allowPending || pendingJsonFrames.length === 0) return;
				queueFrame({
					type: "session",
					schemaVersion: RUN_JSON_SCHEMA_VERSION,
					mode: "main",
					id: null,
					pending: true,
					timestamp: startedAt,
					cwd: process.cwd(),
				});
			} else {
				queueFrame({
					type: "session",
					schemaVersion: RUN_JSON_SCHEMA_VERSION,
					mode: "main",
					id: sessionId,
					timestamp: startedAt,
					cwd: process.cwd(),
				});
			}
		}
		jsonHeaderWritten = true;
		for (const frame of pendingJsonFrames) queueFrame(frame);
		pendingJsonFrames.length = 0;
	};

	// A full stream's last line says whether the run succeeded, which the model's own turn_end cannot (S-51).
	let runEndWritten = false;
	const writeRunEnd = (terminal: HeadlessTerminalOutcome, answerState?: HeadlessStoredAnswer["state"]): void => {
		if (mode !== "json" || runEndWritten) return;
		runEndWritten = true;
		// The v2 envelope's `tools` (CLI audit 8): the main agent's own calls, the ones refused or failed, and the paths it wrote.
		const totals = toolTotals(runStats.toolStats);
		const unwritten = failedWrites(runStats);
		const scriptedAnswers = scriptedAnswersList();
		const snapshot = chat.lastRunSnapshot?.();
		const route =
			snapshot && (snapshot.connectionId || snapshot.wireModelId)
				? {
						...(snapshot.connectionId ? { connection: snapshot.connectionId } : {}),
						...(snapshot.wireModelId ? { model: snapshot.wireModelId } : {}),
					}
				: undefined;
		noteMainRunV2({
			tools: {
				calls: totals.calls,
				refused: totals.blocked,
				...(totals.failed > 0 ? { failed: totals.failed } : {}),
				writes: writtenPaths(runStats),
				...(unwritten.length > 0 ? { failedWrites: unwritten } : {}),
			},
			...(scriptedAnswers.length > 0 ? { scriptedAnswers } : {}),
			...(route !== undefined ? { route } : {}),
			...(answerState !== undefined ? { answerState } : {}),
		});
		writeJsonHeader(true, true);
		queueFrame({ type: "run_end", ...runVerdict(terminal, new Date().toISOString()) });
	};

	// A full stream's one `verify` frame, ahead of run_end on every path; nothing follows run_end (CLI-P8).
	let verifyFrameWritten = false;
	const writeVerifyFrame = (checks: RunJsonVerifyResult[] | null): void => {
		if (checks === null || mode !== "json" || verifyFrameWritten || runEndWritten) return;
		verifyFrameWritten = true;
		writeJsonHeader(true);
		writeMainFrame({ type: "verify", checks });
	};

	return {
		queueFrame,
		segmentFrame,
		writeMainFrame,
		writeJsonHeader,
		writeVerifyFrame,
		writeRunEnd,
		flushFrames: () => frameChain,
	};
}
