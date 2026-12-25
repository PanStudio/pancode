// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One operator shell line, run the way the terminal's `!cmd` and `!!cmd` run
 * it. The terminal editor and ACP's `_pancode/session/shell` both call this,
 * so the timeout, the sandboxed runner, the information-flow labeling and the
 * recorded entry cannot drift between the two surfaces. Admission (refused
 * while a turn runs, one line at a time) and where the entry is appended stay
 * with each surface, because each owns its own turn and session state.
 */

import {
	BASH_DEFAULT_TIMEOUT_MS,
	type BashCommandProgress,
	type BashCommandResult,
	bashSecretValues,
	runBashCommand,
} from "../../core/bash-exec.js";
import { combineSafeOutput } from "../../core/safe-exec.js";
import { CumulativeOutputMask, maskCommandOutput } from "../../lib/output-mask/output-mask.js";
import type { SessionEntryInput } from "./contract.js";

export const OPERATOR_SHELL_TIMEOUT_MS = BASH_DEFAULT_TIMEOUT_MS;

type OperatorShellEntryInput = Extract<SessionEntryInput, { kind: "bashExecution" }>;

interface OperatorShellLineInput {
	command: string;
	cwd: string;
	/** `!!cmd`: the output is recorded but never joins the model's context. */
	excludeFromContext: boolean;
	/** The leaf when the line started; the recorded entry stays anchored there. */
	parentTurnId: string | null;
	signal: AbortSignal;
	onUpdate?: (progress: BashCommandProgress) => void;
	/**
	 * Labels the information-flow sources the command names before its output
	 * joins the context, the way a bash tool call is labeled. Returns why the
	 * label could not be recorded, and the output then stays out of context.
	 */
	label?: (command: string, cwd: string) => string | null;
	/**
	 * Takes over what the line put in the background, once the shell itself is done, and returns the note its record ends
	 * with. `excluded` says the output stays out of context. Without it the line lasts as long as all it started.
	 */
	onLeftRunning?: (excluded: boolean) => string;
	runBash?: typeof runBashCommand;
}

interface OperatorShellLineRun {
	result: BashCommandResult;
	entry: OperatorShellEntryInput;
	/** Why output the operator meant to share was kept out of context, or null. */
	unlabeled: string | null;
	/** What the line left running, once that is gone too: its result and everything it printed. */
	rest?: Promise<{ result: BashCommandResult; output: string }>;
}

export async function runOperatorShellLine(input: OperatorShellLineInput): Promise<OperatorShellLineRun> {
	// Live output and the record are masked as a bash call's are: the record can join the model's context and is written to
	// the session ledger, and the live frames reach the terminal and an ACP client. The command starts in this tick, so a
	// shutdown that follows can abort it, and a frame that arrives before the credential values are known is not shown.
	let masks: { stdout: CumulativeOutputMask; stderr: CumulativeOutputMask } | null = null;
	const secretsReady = bashSecretValues().then((secrets) => {
		masks = { stdout: new CumulativeOutputMask(secrets), stderr: new CumulativeOutputMask(secrets) };
		return secrets;
	});
	const onUpdate = input.onUpdate;
	const { onLeftRunning } = input;
	let shellLeft: (soFar: BashCommandResult) => void = () => {};
	const left = new Promise<BashCommandResult>((resolve) => {
		shellLeft = resolve;
	});
	const running = (input.runBash ?? runBashCommand)(input.command, {
		cwd: input.cwd,
		timeoutMs: OPERATOR_SHELL_TIMEOUT_MS,
		signal: input.signal,
		...(onLeftRunning ? { onShellLeft: shellLeft } : {}),
		...(onUpdate
			? {
					onUpdate: (progress: BashCommandProgress) => {
						if (masks === null) return;
						onUpdate({
							...progress,
							stdout: masks.stdout.frame(progress.stdout),
							stderr: masks.stderr.frame(progress.stderr),
						});
					},
				}
			: {}),
	});
	const [{ result, takeOver }, secrets] = await Promise.all([
		Promise.race([
			running.then((result) => ({ result, takeOver: undefined })),
			left.then((result) => ({ result, takeOver: onLeftRunning })),
		]),
		secretsReady,
	]);
	const ready = masks ?? { stdout: new CumulativeOutputMask(secrets), stderr: new CumulativeOutputMask(secrets) };
	const unlabeled = input.excludeFromContext ? null : (input.label?.(input.command, input.cwd) ?? null);
	const finalOutput = (settled: BashCommandResult): string => {
		const ending = settled.aborted || settled.timedOut || settled.outputCapped ? "cut-off" : "complete";
		return combineSafeOutput({
			stdout: ready.stdout.final(settled.stdout, ending),
			stderr: ready.stderr.final(settled.stderr, ending),
		});
	};
	const excludeFromContext = input.excludeFromContext || unlabeled !== null;
	const output = takeOver
		? withNotes(
				combineSafeOutput({ stdout: ready.stdout.frame(result.stdout), stderr: ready.stderr.frame(result.stderr) }),
				[takeOver(excludeFromContext)],
			)
		: withNotes(finalOutput(result), statusNotes(result, secrets));
	return {
		result,
		unlabeled,
		entry: {
			kind: "bashExecution",
			parentTurnId: input.parentTurnId,
			command: input.command,
			output,
			exitCode: result.exitCode,
			cancelled: result.aborted,
			truncated: result.outputCapped,
			excludeFromContext,
		},
		...(takeOver ? { rest: running.then((settled) => ({ result: settled, output: finalOutput(settled) })) } : {}),
	};
}

function statusNotes(result: BashCommandResult, secrets: readonly string[]): string[] {
	const notes: string[] = [];
	if (result.aborted) notes.push("command aborted");
	if (result.timedOut) notes.push(`command timed out after ${OPERATOR_SHELL_TIMEOUT_MS}ms`);
	if (result.outputCapped) notes.push("command output exceeded the inline output limit");
	if (result.error && result.stdout.trim().length === 0 && result.stderr.trim().length === 0)
		notes.push(maskCommandOutput(result.error.message, secrets));
	return notes;
}

/** `output` with each note on its own bracketed line beneath it. */
export function withNotes(output: string, notes: readonly string[]): string {
	if (notes.length === 0) return output;
	return [output.replace(/\s+$/u, ""), ...notes.map((note) => `[${note}]`)].filter((part) => part.length > 0).join("\n");
}
