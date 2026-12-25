// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Type } from "typebox";
import {
	BASH_DEFAULT_TIMEOUT_MS,
	BASH_HARD_CAP_BYTES,
	type BashCommandResult,
	type BashTimeoutLimit,
	bashSearchPath,
	bashSecretValues,
	combineLiveBashOutput,
	runBashCommand,
} from "../core/bash-exec.js";
import { withoutLeadingCdTo } from "../core/leading-cd.js";
import { neutralizeFraming, TOOL_RESULT_NOTES_SEPARATOR, toolResultNote } from "../core/reminder-framing.js";
import { combineSafeOutput, resolveSafeCwd } from "../core/safe-exec.js";
import { egressResultNote } from "../core/sandbox/egress/bridge.js";
import { mainSandboxWriteHint } from "../core/sandbox/main-session.js";
import { SUDO_PASSWORD_FAILURE } from "../core/sudo-password.js";
import { runDeadlineAt } from "../core/termination-phase.js";
import { ToolNames } from "../core/tool-names.js";
import { callVerdict } from "../domains/safety/check-classifier.js";
import { echoedCheckStatus } from "../domains/safety/check-command-shape.js";
import { readCommand } from "../domains/safety/command-reading.js";
import { callChangesTree } from "../domains/safety/run-effects.js";
import { isCheckStep } from "../domains/safety/shell-command-verdict.js";
import { UNSANDBOXED_REASON_DESCRIPTION } from "../domains/safety/unsandboxed-reason.js";
import { CumulativeOutputMask } from "../lib/output-mask/output-mask.js";
import {
	type BackgroundShellLiveOutput,
	backgroundShellLabel,
	renderBackgroundShellResult,
} from "./background-work.js";
import { bashObservedLines } from "./bash-observed-lines.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import { expandPath } from "./path-utils.js";
import { toolPresentationPolicy } from "./presentation.js";
import { cacheWaitSliceMs, type ToolInvokeOptions } from "./registry/contract.js";
import {
	deterministicDiagnosticSummary,
	type NormalizedToolResultDisposition,
	type ToolResultContextDisposition,
	type ToolResultDisposition,
} from "./result-disposition.js";
import { invocationToolResultMaxBytes, shapeToolResult, writeToolOffloadWithError } from "./result-shaping.js";
import { shellExitSpeaksForCommand } from "./shell-exit-scope.js";
import type { ToolResult, ToolResultDetails } from "./tool-spec.js";
import { DEFAULT_MAX_LINES, truncateTailAtToken } from "./truncate.js";
import { byteLength, truncateUtf8 } from "./truncate-utf8.js";

// Operator presentation cap, tail-biased because diagnostics usually land last. Display only: what reaches the
// model is bounded by `context.toolResultMaxBytes` (#66).
export const BASH_DISPLAY_MAX_BYTES = 16 * 1024;
type BashOutputPolicy = "full" | "bounded" | "summary" | "metadata-only";

const BASH_OUTPUT_POLICIES = new Set<BashOutputPolicy>(["full", "bounded", "summary", "metadata-only"]);

// A context disposition declares the 16 MiB capture guard as its source ceiling and defers to the registry's
// invocation budget (`context.toolResultMaxBytes`, default 65536), so higher presets are not silently cut at
// 64 KiB (#66). A bounded result keeps head and tail: a tail alone kept the least useful end of a search.
function bashContextDisposition(
	policy: BashOutputPolicy,
	maxBytes: number = BASH_HARD_CAP_BYTES,
): ToolResultContextDisposition & { maxBytes: number } {
	if (policy === "full") {
		return { mode: "full", maxBytes, downgradeExcerpt: "tail" };
	}
	if (policy === "summary") {
		return {
			mode: "summary",
			maxBytes,
			strategy: "diagnostic",
			redact: true,
		};
	}
	if (policy === "metadata-only") return { mode: "metadata-only", maxBytes };
	return { mode: "bounded", maxBytes, excerpt: "head-tail" };
}

/** Canonical default attached by the builtin catalog and reused by direct registries. */
export const BASH_DEFAULT_RESULT_DISPOSITION: ToolResultDisposition = {
	presentation: {
		...toolPresentationPolicy(ToolNames.Bash),
		maxBytes: BASH_DISPLAY_MAX_BYTES,
		overflow: "tail",
	},
	context: bashContextDisposition("bounded"),
};

/** Pure, idempotent normalization used by registry admission and direct calls. */
function normalizeBashArguments(args: Record<string, unknown>): Record<string, unknown> {
	return args.output_policy === undefined ? { ...args, output_policy: "bounded" } : args;
}

function bashOutputPolicy(args: Record<string, unknown>): BashOutputPolicy | null {
	const value = args.output_policy;
	return typeof value === "string" && BASH_OUTPUT_POLICIES.has(value as BashOutputPolicy)
		? (value as BashOutputPolicy)
		: null;
}

function resolveBashResultDisposition(
	args: Record<string, unknown>,
	declared: ToolResultDisposition | undefined = BASH_DEFAULT_RESULT_DISPOSITION,
): ToolResultDisposition {
	const policy = bashOutputPolicy(args) ?? "bounded";
	const base = declared ?? BASH_DEFAULT_RESULT_DISPOSITION;
	return { presentation: base.presentation, context: bashContextDisposition(policy) };
}

function normalizedBashDisposition(
	policy: BashOutputPolicy,
	maxBytes: number = BASH_HARD_CAP_BYTES,
): NormalizedToolResultDisposition {
	return {
		presentation: {
			...BASH_DEFAULT_RESULT_DISPOSITION.presentation,
			maxBytes: Math.min(BASH_DISPLAY_MAX_BYTES, maxBytes),
		},
		context: bashContextDisposition(policy, maxBytes),
	};
}

/**
 * Truncation and summaries both discard the trailing newline, which is what tells the live row the last line is
 * finished, so `Local: http://localhost:5173` would stall at its colon (#446).
 */
function closedLikeSource(rawOutput: string, shown: string): string {
	return shown.length > 0 && /\s$/u.test(rawOutput) && !/\s$/u.test(shown) ? `${shown}\n` : shown;
}

/** Bound a cumulative live snapshot without writing an offload file per tick. */
export function shapeBashProgress(rawOutput: string, outputBytes: number, policy: BashOutputPolicy): ToolResult {
	let output: string;
	if (policy === "metadata-only") {
		output = `bash: running; captured ${outputBytes} bytes; stdout/stderr omitted by metadata-only policy`;
	} else if (policy === "summary") {
		output = closedLikeSource(rawOutput, deterministicDiagnosticSummary(rawOutput, BASH_DISPLAY_MAX_BYTES, true).text);
	} else {
		const { content } = truncateTailAtToken(
			rawOutput,
			{ maxLines: DEFAULT_MAX_LINES, maxBytes: BASH_DISPLAY_MAX_BYTES },
			"all",
		);
		output = closedLikeSource(rawOutput, content);
	}
	return {
		kind: "ok",
		output,
		details: {
			progress: { outputBytes },
			resultSize: {
				bytes: outputBytes,
				shownBytes: byteLength(output),
				maxBytes: BASH_DISPLAY_MAX_BYTES,
				truncated: byteLength(rawOutput) > byteLength(output),
				policy,
			},
		},
	};
}

/** Keep `link/..` intact: the kernel must follow the link before stepping up (#77). */
function unavailableLauncher(launcher: string, cwd: string): boolean {
	const search = bashSearchPath();
	if (search === null || process.platform === "win32") return false;
	const candidates = launcher.includes("/")
		? [launcher]
		: search.split(path.delimiter).map((dir) => `${dir || "."}/${launcher}`);
	return candidates.every((file) => {
		try {
			accessSync(path.isAbsolute(file) ? file : `${cwd}/${file}`, constants.X_OK);
			return false;
		} catch (error) {
			return (
				error instanceof Error &&
				"code" in error &&
				(error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES")
			);
		}
	});
}

/** A running check can remove its own executable and print a shell diagnostic. Probe both sides of the call (#77). */
function missingCheckLauncher(command: string, cwd: string): string | undefined {
	const [step, next, ...rest] = readCommand(command).checkSteps;
	if (!step?.literal || step.grouped || step.check !== 0 || !isCheckStep(step)) return undefined;
	const launcher = step.argv[0];
	if (!launcher) return undefined;
	const redirects = step.tokens.length - step.argv.length;
	if (redirects && !(redirects === 3 && command.slice(0, step.tokens.at(-1)?.end).endsWith(" 2>&1"))) return undefined;
	const pipe =
		step.joinedBy === "|" &&
		next?.argv[0] === "tail" &&
		next.literal &&
		next.tokens.length === next.argv.length &&
		rest.length === 0;
	if (next && step.joinedBy !== ";" && !pipe) return undefined;
	return unavailableLauncher(launcher, cwd) ? launcher : undefined;
}

function checkCouldNotStart(
	command: string,
	cwd: string,
	result: BashCommandResult,
	echoed: number | null,
	launcher: string,
): boolean {
	const code = echoed ?? result.exitCode;
	if (code !== 126 && code !== 127) return false;
	const [step] = readCommand(command).checkSteps;
	if (step?.joinedBy === ";" && echoed === null) return false;
	const merged = step && step.tokens.length !== step.argv.length;
	const diagnostic = (merged ? result.stdout : result.stderr).trim().split("\n");
	if (echoed !== null && merged) diagnostic.pop();
	if (diagnostic.length !== 1 || (merged ? result.stderr : echoed === null && result.stdout)) return false;
	const match =
		/^(?:\/[^:\n]*\/)?bash: (?:line \d+: )?([^:\n]+): (command not found|No such file or directory|Permission denied|Is a directory)$/u.exec(
			diagnostic[0] ?? "",
		);
	const named = match?.[1];
	if (!named || (named !== launcher && !(code === 126 && path.isAbsolute(named) && path.basename(named) === launcher)))
		return false;
	return unavailableLauncher(launcher, cwd);
}

function bashResultDetails(
	result: Awaited<ReturnType<typeof runBashCommand>>,
	rawOutput: string,
	outcome: "success" | "nonzero" | "timeout" | "abort" | "output-cap",
	elapsedMs?: number,
	command?: string,
	cwd?: string,
	launcher?: string,
): ToolResultDetails {
	const exitSpeaks = command === undefined || shellExitSpeaksForCommand(command);
	// `check; echo "EXIT=$?"` printed the check's own status; the completion assessor judges the check on it.
	const checkExitCode =
		exitSpeaks || outcome !== "success" || result.outputCapped ? null : echoedCheckStatus(command, result.stdout);
	return {
		outcome,
		...(elapsedMs === undefined ? {} : { elapsedMs }),
		// The model read a chained command's trailing `echo` status as the suite's; say whose status this is.
		...(exitSpeaks ? {} : { exitScope: "last-command" }),
		...(checkExitCode === null ? {} : { checkExitCode }),
		...(command && cwd && launcher && checkCouldNotStart(command, cwd, result, checkExitCode, launcher)
			? { unresolved: true }
			: {}),
		// `message` trims the output, and a killed process's last line releases only if whitespace finished it (#446).
		outputEndsOpen: /\S$/u.test(rawOutput),
		exitCode: result.exitCode,
		signal: result.signal,
		timedOut: result.timedOut,
		aborted: result.aborted,
		outputCapped: result.outputCapped,
		outputBytes: result.outputBytes,
		retainedBytes: byteLength(rawOutput),
		stdoutBytes: byteLength(result.stdout),
		stderrBytes: byteLength(result.stderr),
		observedStdoutBytes: result.observedStdoutBytes,
		observedStderrBytes: result.observedStderrBytes,
		retainedStdoutBytes: result.retainedStdoutBytes,
		retainedStderrBytes: result.retainedStderrBytes,
		...(result.sandbox === undefined ? {} : { sandbox: result.sandbox }),
	};
}

/**
 * Lines a `grep -n` / `rg -n` printed, for citation grounding, only when the model's context holds the whole output:
 * `| head` ends grep with SIGPIPE under pipefail, so a nonzero exit still printed them (bt-29).
 */
function observedLinesDetail(
	command: string,
	rawOutput: string,
	policy: BashOutputPolicy,
	cwd: string,
	toolResultMaxBytes: number | undefined,
): { observedLines?: Record<string, number[]> } {
	// Follow the effective invocation budget up to the 16 MiB capture ceiling, keeping the 1024-byte header reserve (#66).
	const contextMaxBytes = Math.min(
		BASH_HARD_CAP_BYTES,
		invocationToolResultMaxBytes(toolResultMaxBytes === undefined ? undefined : { toolResultMaxBytes }),
	);
	if ((policy !== "bounded" && policy !== "full") || byteLength(rawOutput) > contextMaxBytes - 1024) return {};
	const observedLines = bashObservedLines(command, rawOutput, cwd);
	return observedLines === undefined ? {} : { observedLines };
}

/** Finalize cap retention before projection so every policy carries the actual outcome. */
export function bashOutputCapResult(
	result: BashCommandResult,
	policy: BashOutputPolicy,
	context?: { sessionId?: string; toolResultMaxBytes?: number },
): ToolResult {
	const raw = combineSafeOutput(result);
	const bytes = byteLength(raw);
	const cap = Math.min(BASH_DISPLAY_MAX_BYTES, invocationToolResultMaxBytes(context));
	const bodyBudget = Math.max(0, cap - 2048);
	const showBody = policy === "full" || policy === "bounded";
	const inline = showBody && bytes <= bodyBudget;
	const preview = inline
		? raw
		: showBody
			? truncateTailAtToken(raw, { maxBytes: Math.max(1, bodyBudget), maxLines: DEFAULT_MAX_LINES }).content
			: "";
	let offloadPath: string | null = null;
	let offloadError: string | undefined;
	let savedBytes = 0;
	let discardedBytes = 0;
	let retention: string;
	if (inline) {
		retention = `Partial output shown inline (${bytes} decoded output bytes).`;
	} else {
		const saved = truncateUtf8(raw, BASH_HARD_CAP_BYTES, "");
		const offload = writeToolOffloadWithError(saved, context, BASH_HARD_CAP_BYTES);
		if (offload.ok) {
			offloadPath = offload.path;
			savedBytes = byteLength(saved);
			discardedBytes = bytes - savedBytes;
			retention = `Partial output offloaded to ${offloadPath} (${savedBytes} decoded output bytes saved).`;
			if (discardedBytes > 0)
				retention += ` Retention truncated by the ${BASH_HARD_CAP_BYTES}-byte (16 MiB) offload ceiling; ${discardedBytes} decoded output bytes discarded from the offload.`;
		} else {
			offloadError = offload.error;
			discardedBytes = bytes - byteLength(preview);
			retention = `Partial-output retention failed; no offload was written (${offload.error}). ${byteLength(preview)} decoded output bytes shown inline; ${discardedBytes} decoded output bytes discarded.`;
		}
	}
	const status = `bash: command output exceeded the ${BASH_HARD_CAP_BYTES}-byte (16 MiB) hard cap and was stopped. Observed stdout: ${result.observedStdoutBytes ?? "unavailable"} bytes, stderr: ${result.observedStderrBytes ?? "unavailable"} bytes; retained stream stdout: ${result.retainedStdoutBytes ?? "unavailable"} bytes, stderr: ${result.retainedStderrBytes ?? "unavailable"} bytes. ${retention} Use run_script to stream unbounded output to .pancode/runs/<runId>/ instead.`;
	const message = preview.length > 0 ? `${neutralizeFraming(preview)}\n\n${status}` : status;
	const disposition = normalizedBashDisposition(policy, cap);
	return {
		kind: "error",
		message,
		modelContext: message,
		details: {
			...bashResultDetails(result, raw, "output-cap"),
			retention: {
				status: inline ? "inline" : offloadPath === null ? "failed" : discardedBytes > 0 ? "truncated" : "offloaded",
				savedBytes,
				discardedBytes,
				...(offloadPath === null ? {} : { offloadPath }),
				...(offloadError === undefined ? {} : { error: offloadError }),
			},
			resultSize: {
				bytes,
				shownBytes: byteLength(message),
				maxBytes: cap,
				truncated: !inline,
				policy,
				...(offloadPath === null ? {} : { offloadPath }),
				...(offloadError === undefined ? {} : { offloadError }),
			},
			resultDisposition: {
				version: 1,
				applications: 1,
				presentation: { ...disposition.presentation, content: message },
				context: {
					requestedMode: policy === "metadata-only" ? "metadata-only" : disposition.context.mode,
					appliedMode: disposition.context.mode,
					maxBytes: cap,
				},
				capturedBytes: bytes,
				displayedBytes: byteLength(message),
				contextBytes: byteLength(message),
				presentationTruncated: !inline,
				contextTruncated: !inline,
				retrieval: retention,
				...(offloadPath === null ? {} : { offloadPath }),
			},
		},
	};
}

// A bash command whose first word is a plain file/dir observer has a
// structured OBSERVE counterpart with paged, budget-aware results.
const OBSERVE_COMMAND_PATTERN = /^\s*(?:cat|head|tail|ls|grep|rg|find)\b/;

const OBSERVE_NUDGE_SESSION_LIMIT = 64;
const observeNudgeSeenSessions = new Set<string>();

/** A verbose pytest timeout should name the last test the process announced. */
export function lastActivePytestTest(command: string, output: string): string | null {
	if (!/\bpytest\b/u.test(command)) return null;
	const lines = output.split(/\r?\n|\r/u);
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		// biome-ignore lint/suspicious/noControlCharactersInRegex: pytest can color its verbose test names.
		const line = lines[index]?.replace(/\u001b\[[0-9;]*m/gu, "") ?? "";
		// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters from echoed process output.
		const candidate = line.match(/(?:^|\s)([\w./-]+\.py(?:::[^\s\u0000-\u001f\u007f]+)+)/u)?.[1];
		if (candidate) return truncateUtf8(candidate, 240, "...");
	}
	return null;
}

/**
 * One nudge per session, on the first successful observer-shaped bash call.
 * Point-of-failure conditioning like the edit-result validation nudge:
 * measured orientation runs opened with ten bash cat/ls calls while the
 * structured observe tools sat unused in the surface; result-time text beats
 * static prompt lines. Appending to the result keeps the per-session tool
 * surface and prompt prefix byte-stable.
 */
function observeToolsNudge(command: string, sessionId: string | undefined): string {
	if (!OBSERVE_COMMAND_PATTERN.test(command)) return "";
	const key = sessionId ?? "no-session";
	if (observeNudgeSeenSessions.has(key)) return "";
	if (observeNudgeSeenSessions.size >= OBSERVE_NUDGE_SESSION_LIMIT) {
		const oldest = observeNudgeSeenSessions.values().next().value;
		if (oldest !== undefined) observeNudgeSeenSessions.delete(oldest);
	}
	observeNudgeSeenSessions.add(key);
	// Framed as a note so the operator's row reads it as one and not as the command's last lines of output.
	return `${TOOL_RESULT_NOTES_SEPARATOR}${toolResultNote(
		"info",
		"prefer the structured observe tools over shell file inspection: read pages files with " +
			"offset/limit; grep, find, ls and code_nav, direct or through gateway, search and map symbols. Their " +
			"results are capped and continuable; keep bash for builds, git, and scripts.",
	)}`;
}

const PANCODE_ISSUE_COMMAND = /\bgh\s+(?:issue\s+create\b|api\s+\S*\/issues\b)/u;
const PANCODE_REPORT_NUDGE =
	"PanCode has /report, which checks for duplicates, shows the operator the exact text and attaches versions.";

/**
 * Password prompts (sudo or polkit) that failed for want of a terminal; see `SUDO_PASSWORD_FAILURE`.
 */
const SUDO_PASSWORD_HINT =
	"bash: this command needs the operator's password (sudo or polkit), and a tool command cannot ask for it. Ask the operator to run it in their own terminal as `sudo <command>` (they can press Ctrl+Z to suspend PanCode, run it, then type fg), and continue when they say it is done. Do not retry it through script, expect, a pseudo-terminal, sudo -S or a piped password.";

const NO_TERMINAL_FAILURE =
	/\/dev\/tty: No such device or address|open terminal failed|\bnot a (?:tty|terminal)\b|input device is not a TTY|a terminal is required|Inappropriate ioctl for device/iu;

/**
 * A command runs in a session of its own with no controlling terminal, so the TUI's terminal is never its terminal
 * (M-12). Password prompts (sudo or polkit) are recognized first because a pseudo-terminal still has nobody to type
 * the password; every other no-terminal failure says why and where an interactive program can run.
 */
function noTerminalHint(output: string): string | null {
	if (process.platform === "win32") return null;
	if (SUDO_PASSWORD_FAILURE.test(output)) return SUDO_PASSWORD_HINT;
	if (!NO_TERMINAL_FAILURE.test(output)) return null;
	return "bash: the command looks like it needed a terminal. Tool commands run without one, so they cannot reach the TUI's terminal; give an interactive program a pseudo-terminal of its own.";
}

/**
 * A `gh` issue filed against PanCode's own repository bypasses /report (R-12). The call is not blocked, since the
 * operator's credential is theirs; the result gains one note naming the route that dedups, shows the text and adds
 * versions.
 */
function pancodeIssueNudge(command: string): string {
	if (!PANCODE_ISSUE_COMMAND.test(command) || !/panmorphic\/pancode/iu.test(command)) return "";
	return `${TOOL_RESULT_NOTES_SEPARATOR}${toolResultNote("info", PANCODE_REPORT_NUDGE)}`;
}

/** `5m`, `1h`, `90s`: a limit in the words a person reads it in; `300000ms` made the operator do arithmetic. */
function limitWords(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	if (seconds % 60 === 0) return `${seconds / 60}m`;
	return `${seconds}s`;
}

/** `60 min (3600000 ms)`: the timeout in human units with the raw value the model passed as timeout_ms. */
function timeoutWords(ms: number): string {
	if (ms < 1000) return `${ms} ms`;
	const seconds = ms / 1000;
	const human =
		seconds >= 3600 && seconds % 3600 === 0
			? `${seconds / 3600} h`
			: seconds >= 60 && seconds % 60 === 0
				? `${seconds / 60} min`
				: `${Math.round(seconds * 10) / 10} s`;
	return `${human} (${ms} ms)`;
}

const TEST_RUN_COMMAND =
	/\b(?:pytest|vitest|jest|node\s+(?:[^|;&]*\s)?--test\b|(?:pnpm|npm|yarn)\s+(?:run\s+|-s\s+)*test(?::[\w-]+)?\b|go\s+test|cargo\s+test|ctest)\b/u;

/**
 * A timeout is the command outliving its own limit, not the tool going away: a model that read the old test-run wording
 * after a lock wait concluded bash had stopped answering. The test-run hint stays for commands that look like test runs.
 * A stop at the run's --timeout deadline names that deadline (`runTimeoutMs`, counted from process start, is the
 * --timeout itself) and says the run's time is spent; a command the deadline kept from starting printed nothing because
 * it never ran, so it gets neither the printed-nothing note nor the next-call advice (XR-12).
 */
function bashTimeoutStatus(
	command: string,
	limit: BashTimeoutLimit,
	printedNothing: boolean,
	lastActiveTest: string | null,
	requestedMs: number,
	runTimeoutMs: number | null,
	shellExitedBeforeTimeout?: { exitCode: number; afterMs: number },
): string {
	const deadline = `the run's --timeout deadline${runTimeoutMs === null ? "" : ` (${Math.round(runTimeoutMs / 1000)} s)`}`;
	if (limit.by === "run-deadline" && limit.ms === 0)
		return `bash: ${deadline} had passed before this command started, so it did not run (${timeoutWords(requestedMs)} requested). The run's time is spent, so no further command can run in it.`;
	let status =
		limit.by === "idle"
			? `bash: this command printed nothing and used no CPU for ${timeoutWords(limit.ms)} and was stopped as idle (safety.limits.bashIdleTimeoutMs), before the ${timeoutWords(requestedMs)} timeout ran out. Under 1% of one core counts as no CPU.`
			: limit.by === "timeout"
				? `bash: this command ran past its own ${timeoutWords(limit.ms)} timeout and was stopped.`
				: `bash: this command was stopped at ${deadline}, before the ${timeoutWords(requestedMs)} requested ran out.`;
	if (shellExitedBeforeTimeout !== undefined) {
		const afterSeconds = Math.round(shellExitedBeforeTimeout.afterMs / 100) / 10;
		status += ` The shell exited with code ${shellExitedBeforeTimeout.exitCode} after ${afterSeconds}s, but background processes it started kept stdout/stderr open until the timeout.`;
	} else if (printedNothing && limit.by !== "idle") {
		status += " It printed nothing before it was stopped (its output went elsewhere, or it was waiting).";
	}
	status +=
		limit.by !== "run-deadline"
			? " The bash tool still works; the next call runs normally."
			: " The run's time is spent, so no further command can run in it.";
	if (lastActiveTest !== null || TEST_RUN_COMMAND.test(command)) {
		status +=
			" Validation did not finish." +
			(lastActiveTest === null ? "" : ` Last active pytest test: ${lastActiveTest}.`) +
			" Narrow the test selection or enable verbose test names before another bounded run.";
	}
	return status;
}

/** An abort is the run ending under the command, never its own timeout, and the model has to be able to tell which (#445). */
function bashAbortStatus(elapsedMs: number, timeoutMs: number, cause: string | null): string {
	const span = `after ${Math.round(elapsedMs / 1000)}s of its ${limitWords(timeoutMs)} time limit`;
	return cause === null
		? `bash: command aborted ${span}. The host ended the run and recorded no cause.`
		: `bash: command aborted ${span}. The host ended the run: ${cause}`;
}

const BASH_URGENT_MAIL_STOP_STATUS =
	"bash: stopped for urgent creator/operator mail; output may be partial; read the steer before retrying";
const BASH_URGENT_MAIL_NOT_STARTED_STATUS =
	"bash: not started because urgent creator/operator mail is waiting; read the steer before retrying";

function bashUrgentMailNotStartedResult(): ToolResult {
	return {
		kind: "error",
		message: BASH_URGENT_MAIL_NOT_STARTED_STATUS,
		details: {
			outcome: "abort",
			aborted: true,
			timedOut: false,
			outputCapped: false,
			exitCode: null,
			signal: null,
			outputBytes: 0,
			retainedBytes: 0,
			stdoutBytes: 0,
			stderrBytes: 0,
			abortCause: "urgent-mail",
		},
	};
}

const BASH_WAIT_SLICE_TAIL_BYTES = 4 * 1024;

interface LiveBashOutputHolder {
	read: (() => BackgroundShellLiveOutput) | undefined;
}

function formatElapsedSeconds(ms: number): string {
	return `${Math.round(ms / 100) / 10}s`;
}

function backgroundedBashResult(id: string, command: string): ToolResult {
	return {
		kind: "ok",
		output: `bash: running in the background as ${id} (${command}); PanCode names it when it ends; monitor(mode="collect", batch_id="${id}") returns its exit code and output; bash command "kill ${id}" stops it.`,
		details: { backgroundId: id, outcome: "backgrounded", unresolved: true },
	};
}

/**
 * `kill sh-2`: a background command has no pid a sandboxed shell could see, so its id takes the place of one. Only with
 * a signal that ends it: `kill -0` asks whether it runs, and bash answers any other form.
 */
const KILL_BACKGROUND = /^\s*kill(?:\s+-(?:9|15|KILL|TERM|INT))?((?:\s+sh-\d+)+)\s*$/u;
const KILL_BACKGROUND_WAIT_MS = 10_000;

async function killBackground(ids: ReadonlyArray<string>, options: ToolInvokeOptions): Promise<ToolResult> {
	const work = options.backgroundWork;
	const known = new Set(work?.list(options.sessionId ?? null).map((shell) => shell.id));
	const unknown = ids.filter((id) => !known.has(id));
	if (work === undefined || unknown.length > 0)
		return { kind: "error", message: `bash: no background command ${unknown.join(", ")} here; monitor lists them` };
	for (const id of ids) work.stop(id, "stopped by the agent");
	const ended = await Promise.all(
		ids.map(async (id) => {
			const shell = await work.wait(id, KILL_BACKGROUND_WAIT_MS, options.signal);
			const result = work.collect(id);
			return shell === null || result === null
				? `${id} was told to stop and has not ended yet; monitor(mode="collect", batch_id="${id}") waits for it`
				: renderBackgroundShellResult(shell, result);
		}),
	);
	return { kind: "ok", output: ended.join("\n\n") };
}

function waitSlicedBashResult(
	id: string,
	command: string,
	elapsedMs: number,
	waitSliceMs: number,
	live: BackgroundShellLiveOutput,
): ToolResult {
	const lines = [
		`bash: running in the background as ${id} (${backgroundShellLabel(command)}) after ${formatElapsedSeconds(elapsedMs)}.`,
		`Waiting yielded at the ${formatElapsedSeconds(waitSliceMs)} cache-TTL wait slice to keep the provider prompt cache warm; the command keeps running with its full timeout intact.`,
		`Continue waiting or collect its exit code and output with monitor(mode="collect", batch_id=${JSON.stringify(id)}).`,
	];
	if (live.omittedByPolicy === true) {
		lines.push(`captured ${live.outputBytes} bytes; stdout/stderr omitted by metadata-only policy.`);
	} else if (live.output.trim().length > 0) {
		lines.push(`tail of output:\n${live.output.trimEnd()}`);
	}
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			backgroundId: id,
			outcome: "backgrounded",
			unresolved: true,
			state: "running",
			waitSliced: true,
			elapsedMs,
			waitSliceMs,
			outputBytes: live.outputBytes,
		},
	};
}

async function startBash(
	args: Record<string, unknown>,
	command: string,
	cwd: string,
	outputPolicy: BashOutputPolicy,
	options: ToolInvokeOptions | undefined,
	signal: AbortSignal | undefined,
	isMailStopped?: () => boolean,
	liveOutput?: LiveBashOutputHolder,
): Promise<ToolResult> {
	const requested =
		typeof args.timeout_ms === "number" && args.timeout_ms > 0 ? args.timeout_ms : BASH_DEFAULT_TIMEOUT_MS;
	// A headless run's --timeout bounds every wait it starts: no shell wait outlives the run (XR-12).
	// The executor arms its timer against the deadline itself, after spawn preparation, and reports which limit armed it.
	const deadlineAt = runDeadlineAt();
	try {
		// Credentials are masked where output is shaped, by known value and by shape, so model context, the cap result
		// and any offload all read the masked text. Each stream is masked once as it grows, and a progress frame holds
		// back a credential its snapshot may have cut.
		const secrets = await bashSecretValues(options?.shellSandbox?.env.secretNames);
		if (isMailStopped?.() === true) return bashUrgentMailNotStartedResult();
		const stdoutMask = new CumulativeOutputMask(secrets);
		const stderrMask = new CumulativeOutputMask(secrets);
		let liveProgress = { stdout: "", stderr: "", outputBytes: 0 };
		let pendingStdout = "";
		let pendingStderr = "";
		let observedBytes = 0;
		let liveActive = liveOutput !== undefined;
		if (liveOutput !== undefined) {
			liveOutput.read = () => {
				const outputBytes = Math.max(liveProgress.outputBytes, observedBytes);
				if (outputPolicy === "metadata-only") {
					return { output: "", outputBytes, omittedByPolicy: true };
				}
				if (!liveActive) {
					return { output: "", outputBytes };
				}
				const masked = combineLiveBashOutput({
					stdout: stdoutMask.frame(liveProgress.stdout + pendingStdout),
					stderr: stderrMask.frame(liveProgress.stderr + pendingStderr),
				});
				const { content } = truncateTailAtToken(
					masked,
					{ maxLines: DEFAULT_MAX_LINES, maxBytes: BASH_WAIT_SLICE_TAIL_BYTES },
					"all",
				);
				return { output: neutralizeFraming(content), outputBytes };
			};
		}
		const runOptions: Parameters<typeof runBashCommand>[1] = {
			cwd,
			timeoutMs: requested,
			...(deadlineAt === null ? {} : { deadlineAt }),
			...(signal === undefined ? {} : { signal }),
			...(options?.shellSandbox === undefined ? {} : { shellSandbox: options.shellSandbox }),
			...(options?.bashIdleMs !== undefined && options.bashIdleMs > 0 ? { idleMs: options.bashIdleMs } : {}),
			...(options?.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
			// Each piece is masked as it arrives, so a large output is not masked in one stall when the command ends (SC-7).
			onOutput: (target, text) => {
				(target === "stdout" ? stdoutMask : stderrMask).append(text);
				if (liveActive) {
					if (target === "stdout") pendingStdout += text;
					else pendingStderr += text;
					observedBytes += byteLength(text);
				}
			},
		};
		const onUpdate = options?.onUpdate;
		if (onUpdate !== undefined || liveOutput !== undefined) {
			runOptions.onUpdate = (progress) => {
				if (liveActive) {
					liveProgress = progress;
					pendingStdout = "";
					pendingStderr = "";
				}
				if (onUpdate !== undefined) {
					const output = combineLiveBashOutput({
						stdout: stdoutMask.frame(progress.stdout),
						stderr: stderrMask.frame(progress.stderr),
					});
					onUpdate(shapeBashProgress(output, progress.outputBytes, outputPolicy));
				}
			};
		}
		const receiptCommand = withoutLeadingCdTo(command, cwd);
		const launcher = missingCheckLauncher(receiptCommand, cwd);
		const startedAt = performance.now();
		let captured: BashCommandResult;
		try {
			captured = await runBashCommand(command, runOptions);
		} finally {
			liveActive = false;
			liveProgress = { stdout: "", stderr: "", outputBytes: 0 };
			pendingStdout = "";
			pendingStderr = "";
			if (liveOutput !== undefined) liveOutput.read = undefined;
		}
		const elapsedMs = Math.round(performance.now() - startedAt);
		// The proxy's note on what the command's network did rides after every outcome's text.
		const egressNote = egressResultNote(captured.egress);
		const noted = (verdict: ToolResult): ToolResult => {
			if (egressNote === null) return verdict;
			if (verdict.kind === "ok") return { ...verdict, output: `${verdict.output}\n\n${egressNote}` };
			return verdict.kind === "error" ? { ...verdict, message: `${verdict.message}\n\n${egressNote}` } : verdict;
		};
		// A command stopped by a signal, its timeout or the byte cap may end inside a credential.
		const ending = captured.aborted || captured.timedOut || captured.outputCapped ? "cut-off" : "complete";
		const result = {
			...captured,
			stdout: stdoutMask.final(captured.stdout, ending),
			stderr: stderrMask.final(captured.stderr, ending),
		};
		const { error, aborted, timedOut, outputCapped } = result;
		const limit: BashTimeoutLimit = captured.timeoutLimit ?? { by: "timeout", ms: requested };
		const rawOutput = combineSafeOutput(result);
		// Command output cannot speak in the host's voice: a `[middleware:` line or a reminder tag in it is made inert,
		// so only the notes appended below read as host notes.
		const shown = neutralizeFraming(rawOutput);
		const output = shown.trim();
		const abortCause = aborted ? (options?.abortCause?.() ?? null) : null;
		// The run's --timeout shuts the run down at the same instant this command's deadline timer fires, so the run's
		// abort and the timer race and a result can carry both flags. Whichever landed first, a stop on or past the
		// deadline with no other recorded cause is the deadline's, judged on unrounded time (XR-12).
		const deadlineStop =
			deadlineAt !== null &&
			((timedOut && limit.by === "run-deadline") || (aborted && abortCause === null && performance.now() >= deadlineAt));
		// A check cut short reached no verdict, so it carries the not-run marker `verify` gives its own, not a failure's.
		// A command that also edits goes without it: the marker says nothing ran, so the edit would leave no record.
		const cutShort =
			aborted &&
			callVerdict(ToolNames.Bash, { command }, false, cwd) === "check" &&
			!callChangesTree(ToolNames.Bash, { command }, cwd)
				? { unresolved: true }
				: undefined;
		const mailWon = aborted && !timedOut && !outputCapped && !deadlineStop && isMailStopped?.() === true;
		if (mailWon) {
			const partial = outputPolicy === "metadata-only" ? "" : output;
			return noted({
				kind: "error",
				message: partial.length > 0 ? `${BASH_URGENT_MAIL_STOP_STATUS}\n\n${partial}` : BASH_URGENT_MAIL_STOP_STATUS,
				details: { ...bashResultDetails(result, rawOutput, "abort", elapsedMs), ...cutShort, abortCause: "urgent-mail" },
			});
		}
		// An abort with no cause on a command its own timer already stopped is that timeout, not an unexplained abort.
		if (aborted && !deadlineStop && (abortCause !== null || !timedOut)) {
			const status = bashAbortStatus(elapsedMs, limit.ms, abortCause);
			return noted({
				kind: "error",
				message: output.length > 0 ? `${output}\n\n${status}` : status,
				details: { ...bashResultDetails(result, rawOutput, "abort", elapsedMs), ...cutShort, abortCause },
			});
		}
		if (timedOut || deadlineStop) {
			const lastActiveTest = lastActivePytestTest(command, rawOutput);
			// An abort only lands on a spawned command, so a deadline stop it caused is never the did-not-start case.
			const stopLimit: BashTimeoutLimit =
				deadlineStop && limit.by !== "run-deadline" ? { by: "run-deadline", ms: Math.max(1, limit.ms) } : limit;
			const status = bashTimeoutStatus(
				command,
				stopLimit,
				output.length === 0,
				lastActiveTest,
				requested,
				deadlineAt,
				result.shellExitedBeforeTimeout,
			);
			return noted({
				kind: "error",
				message: output.length > 0 ? `${output}\n\n${status}` : status,
				details: {
					...bashResultDetails(result, rawOutput, "timeout", elapsedMs),
					// Expose the winning timeout cause on every timeout outcome so shortened and metadata-only results keep it (#66).
					timedOutBy: stopLimit.by,
					...(stopLimit.by === "idle" ? { idleMs: stopLimit.ms } : {}),
					...(lastActiveTest === null ? {} : { lastActiveTest }),
					...(result.shellExitedBeforeTimeout === undefined
						? {}
						: { shellExitedBeforeTimeout: result.shellExitedBeforeTimeout }),
				},
			});
		}
		if (outputCapped) return noted(bashOutputCapResult(result, outputPolicy, options));
		// Under pipefail `cmd | head` exits 141 once head stops reading (SIGPIPE): the output is whole, not a failure.
		const pipeClosed = result.exitCode === 141;
		if (error && !pipeClosed) {
			const code = typeof error.code === "number" ? error.code : (error as { code?: string }).code;
			const sandboxHint =
				options?.shellSandbox === undefined ? null : mainSandboxWriteHint(rawOutput, options.shellSandbox);
			const hints = [result.resourceNote ?? null, sandboxHint, noTerminalHint(rawOutput)].filter(
				(hint): hint is string => hint !== null,
			);
			const status = `bash: command failed (exit ${code ?? "?"})${hints.map((hint) => `\n${hint}`).join("")}`;
			const message = `${output.length > 0 ? `${output}\n\n${status}` : `${status}: ${error.message}`}${pancodeIssueNudge(command)}`;
			return noted({
				kind: "error",
				message,
				details: {
					...bashResultDetails(result, rawOutput, "nonzero", elapsedMs, receiptCommand, cwd, launcher),
					...observedLinesDetail(command, rawOutput, outputPolicy, cwd, options?.toolResultMaxBytes),
				},
			});
		}
		const body = shown.length > 0 ? shown : "(no output)";
		const pipeNote = pipeClosed ? "\n\nbash: exit 141: the reading end of a pipe closed early (SIGPIPE)." : "";
		return noted({
			kind: "ok",
			output: `${body}${pipeNote}${observeToolsNudge(command, options?.sessionId)}${pancodeIssueNudge(command)}`,
			details: {
				...bashResultDetails(
					result,
					rawOutput,
					pipeClosed ? "nonzero" : "success",
					elapsedMs,
					receiptCommand,
					cwd,
					launcher,
				),
				...observedLinesDetail(command, rawOutput, outputPolicy, cwd, options?.toolResultMaxBytes),
			},
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { kind: "error", message: `bash: ${msg}` };
	}
}

export const bashTool: BuiltinToolSurface = {
	name: ToolNames.Bash,
	description:
		"Run bash in a fresh child at the workspace root (or cwd); shell state does not persist. Not for what verify, grep, find, git, run_script or data cover. Output has a 16 MiB hard cap that stops the child; run_script streams unbounded output. Default timeout 300s. Before a long install or build, set timeout_ms explicitly (1800000 for 30 min) and confirm the remaining run allows that plus time to collect and report. Headless --timeout or the worker wall clock can stop it sooner. If unsure, defer to the operator. background=true returns at once, not extra time. Use panes for long-lived processes. Networking follows the host and OS isolation; disabling web_fetch does not isolate bash networking. At autonomy default it runs unasked in an OS sandbox when available (workspace and scratch roots writable, secrets hidden); otherwise read-only inspection runs and other commands are reviewed.",
	parameters: Type.Object({
		command: Type.String({ description: "Bash command to execute." }),
		cwd: Type.Optional(
			Type.String({
				description: "Relative subdirectory of the workspace root. Outside the root needs the sandbox.",
			}),
		),
		unsandboxed: Type.Optional(
			Type.Boolean({
				description:
					"Leave the sandbox, only after a command failed because of it (credentials, a path outside the writable roots, startup files like .vscode); the operator decides.",
			}),
		),
		unsandboxed_reason: Type.Optional(Type.String({ description: UNSANDBOXED_REASON_DESCRIPTION })),
		timeout_ms: Type.Optional(
			Type.Number({
				description:
					"Command wall time in milliseconds (default 300000). Set a positive value for a long command, including in background. It cannot extend the run or worker deadline.",
			}),
		),
		background: Type.Optional(
			Type.Boolean({
				description:
					'Requires a session collector. After the completion notice use monitor(mode="collect", batch_id="<id>"). If still running, wait or collect again with the same id; do not resubmit the command. Command "kill <id>" stops it.',
			}),
		),
		output_policy: Type.Optional(
			Type.Union([Type.Literal("full"), Type.Literal("bounded"), Type.Literal("summary"), Type.Literal("metadata-only")], {
				description:
					"Omit for a bounded head and tail; summary for noisy runs; metadata-only when only the outcome matters; full only for known-small output.",
			}),
		),
	}),
	prepareArguments: normalizeBashArguments,
	resolveResultDisposition: resolveBashResultDisposition,
	async run(args, options): Promise<ToolResult> {
		args = normalizeBashArguments(args);
		if (typeof args.command !== "string" || args.command.length === 0) {
			return { kind: "error", message: "bash: missing command argument" };
		}
		const command = args.command;
		const killed = KILL_BACKGROUND.exec(command)?.[1]?.trim().split(/\s+/u);
		if (killed !== undefined && options?.backgroundWork !== undefined) return killBackground(killed, options);
		const outputPolicy = bashOutputPolicy(args);
		if (outputPolicy === null) {
			return {
				kind: "error",
				message: "bash: output_policy must be one of full, bounded, summary, or metadata-only (omit it for bounded)",
				details: { outcome: "invalid-arguments", exitCode: null },
			};
		}
		const cwdArg = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : undefined;
		// Pin the child's cwd inside the session workspace in the tool itself.
		// The safety net blocks escaping cwd arguments at admission; this is the
		// defense-in-depth mirror for paths that reach the tool directly, and it
		// resolves `~` before checking so a home-relative cwd cannot slip past
		// as an unexpanded literal.
		let cwd: string;
		const requestedCwd = cwdArg === undefined ? undefined : expandPath(cwdArg);
		try {
			// The main session at yolo was admitted with a cwd outside the workspace
			// (#419), and a contained call runs where the sandbox bounds its writes.
			cwd =
				(options?.operatorYolo === true || options?.shellSandbox !== undefined) && requestedCwd !== undefined
					? path.resolve(process.cwd(), requestedCwd)
					: resolveSafeCwd(requestedCwd, process.cwd());
		} catch {
			return {
				kind: "error",
				message: `bash: cwd '${cwdArg}' escapes workspace root '${process.cwd()}'; use a typed tool or a project policy entry with explicit cwd`,
			};
		}
		const backgroundWork = options?.backgroundWork;
		if (args.background === true && backgroundWork === undefined) {
			return {
				kind: "error",
				message: "bash: background needs a session that collects it later; run it in the foreground with timeout_ms",
			};
		}
		if (options === undefined) {
			return startBash(args, command, cwd, outputPolicy, undefined, undefined);
		}
		const parentSignal = options.signal;
		const commandInterrupt = args.background === true ? undefined : options.commandInterrupt;
		if (backgroundWork === undefined && commandInterrupt === undefined) {
			return startBash(args, command, cwd, outputPolicy, options, parentSignal);
		}
		let moved = false;
		let settled = false;
		let mailStopped = false;
		let cause: string | null = null;
		const controller = new AbortController();
		let release = (): void => {};
		let detachMail = (): void => {};
		let sliceTimer: ReturnType<typeof setTimeout> | null = null;
		const clearSliceTimer = (): void => {
			if (sliceTimer !== null) {
				clearTimeout(sliceTimer);
				sliceTimer = null;
			}
		};
		const forwardAbort = (): void => {
			clearSliceTimer();
			detachMail();
			release();
			controller.abort();
		};
		if (parentSignal !== undefined) {
			if (parentSignal.aborted) controller.abort();
			else parentSignal.addEventListener("abort", forwardAbort, { once: true });
		}
		const triggerMailStop = (): void => {
			if (moved || settled || mailStopped || parentSignal?.aborted === true || controller.signal.aborted) return;
			if (commandInterrupt?.pending() !== true) return;
			mailStopped = true;
			clearSliceTimer();
			detachMail();
			release();
			controller.abort();
		};
		const isMailStopped = (): boolean => mailStopped && parentSignal?.aborted !== true;
		try {
			if (commandInterrupt !== undefined && parentSignal?.aborted !== true) {
				const unsubscribe = commandInterrupt.subscribe(triggerMailStop);
				detachMail = () => {
					unsubscribe();
					detachMail = () => {};
				};
				if (commandInterrupt.pending()) {
					triggerMailStop();
				}
			}
			if (isMailStopped()) {
				return bashUrgentMailNotStartedResult();
			}
			const childOptions: ToolInvokeOptions = {
				...options,
				...(options.onUpdate === undefined
					? {}
					: {
							onUpdate: (partial) => {
								if (!moved) options.onUpdate?.(partial);
							},
						}),
				abortCause: () => cause ?? options.abortCause?.() ?? null,
			};
			const startedAt = performance.now();
			const liveOutput: LiveBashOutputHolder | undefined = backgroundWork ? { read: undefined } : undefined;
			const settle = startBash(
				args,
				command,
				cwd,
				outputPolicy,
				childOptions,
				controller.signal,
				isMailStopped,
				liveOutput,
			);
			void settle.then(
				() => {
					settled = true;
					clearSliceTimer();
				},
				() => {
					settled = true;
					clearSliceTimer();
				},
			);
			if (backgroundWork === undefined) {
				return await settle;
			}
			const readLiveOutput = (): BackgroundShellLiveOutput =>
				liveOutput?.read?.() ?? {
					output: "",
					outputBytes: 0,
					...(outputPolicy === "metadata-only" ? { omittedByPolicy: true } : {}),
				};
			const moveToBackground = () => {
				moved = true;
				clearSliceTimer();
				detachMail();
				parentSignal?.removeEventListener("abort", forwardAbort);
				// Carry the launching invocation's effective model-result cap into the background store (#66).
				const launchMaxBytes = Math.min(BASH_HARD_CAP_BYTES, invocationToolResultMaxBytes(childOptions));
				const shell = backgroundWork.startShell({
					sessionId: options.sessionId ?? null,
					command,
					...(typeof args.cwd === "string" && args.cwd.length > 0 ? { cwd: args.cwd } : {}),
					maxOutputBytes: launchMaxBytes,
					readLiveOutput,
					abort: (why) => {
						cause = why;
						controller.abort();
					},
				});
				void settle.then(async (result) => {
					// The catalog reads this module while it loads, so a static import here would close a cycle.
					const { builtin } = await import("./builtin-tool-catalog.js");
					backgroundWork.settleShell(
						shell.id,
						shapeToolResult(
							builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" }),
							result,
							childOptions,
							resolveBashResultDisposition(args),
						),
					);
				});
				return shell;
			};
			if (args.background === true) {
				const shell = moveToBackground();
				return backgroundedBashResult(shell.id, command);
			}
			const requested =
				typeof args.timeout_ms === "number" && args.timeout_ms > 0 ? args.timeout_ms : BASH_DEFAULT_TIMEOUT_MS;
			const sliceCandidate = cacheWaitSliceMs(options.promptCacheTtlMs);
			const monitorAllowed =
				(options.allowedTools === undefined || options.allowedTools.includes(ToolNames.Monitor)) &&
				(options.turnConstraints?.allowedTools === undefined ||
					options.turnConstraints.allowedTools.includes(ToolNames.Monitor));
			const waitSliceMs =
				sliceCandidate !== undefined && requested > sliceCandidate && monitorAllowed ? sliceCandidate : undefined;
			const toolCallId =
				options.toolCallId !== undefined && options.toolCallId.length > 0 ? options.toolCallId : undefined;
			if (toolCallId === undefined && waitSliceMs === undefined) {
				return await settle;
			}
			let resolveMoved: (result: ToolResult) => void = () => {};
			const movedPromise = new Promise<ToolResult>((resolve) => {
				resolveMoved = resolve;
			});
			const label = backgroundShellLabel(command);
			if (toolCallId !== undefined && !mailStopped && !controller.signal.aborted && !parentSignal?.aborted) {
				release = backgroundWork.register({
					toolCallId,
					level: "shell",
					label,
					convert: () => {
						if (moved || settled || mailStopped || controller.signal.aborted || parentSignal?.aborted) {
							release();
							return { ok: false, message: `${label} is already cancelling` };
						}
						// Drop the control before moving so a second press reaches whatever sits behind this shell (#58).
						release();
						const shell = moveToBackground();
						resolveMoved(backgroundedBashResult(shell.id, command));
						return { ok: true, message: `${label} moved to the background as ${shell.id}` };
					},
				});
			}
			if (waitSliceMs !== undefined && !mailStopped && !controller.signal.aborted && !parentSignal?.aborted) {
				sliceTimer = setTimeout(() => {
					sliceTimer = null;
					if (moved || settled || mailStopped || controller.signal.aborted || parentSignal?.aborted) return;
					release();
					const shell = moveToBackground();
					const elapsedMs = Math.round(performance.now() - startedAt);
					resolveMoved(waitSlicedBashResult(shell.id, command, elapsedMs, waitSliceMs, readLiveOutput()));
				}, waitSliceMs);
			}
			return await Promise.race([settle, movedPromise]);
		} finally {
			clearSliceTimer();
			release();
			detachMail();
			parentSignal?.removeEventListener("abort", forwardAbort);
		}
	},
};
