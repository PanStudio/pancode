// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The editor's local bash stage: runs one `!` line through the operator shell, paints its card, and
 * owns the process until it settles. The ownership fields live on the editor-submit scope.
 */

import { type BashCommandResult, combineLiveBashOutput } from "../../core/bash-exec.js";
import { combineSafeOutput } from "../../core/safe-exec.js";
import { SUDO_PASSWORD_FAILURE } from "../../core/sudo-password.js";
import type { SessionEntry } from "../../domains/session/index.js";
import { runOperatorShellLine, withNotes } from "../../domains/session/operator-shell.js";
import type { ToolResult } from "../../tools/tool-spec.js";
import { parseEditorBashCommand } from "../editor-bash.js";
import { actionKeyLabel } from "../keybinding-manager.js";
import type { BashTranscriptExecution } from "../renderers/tool-execution.js";
import { renderBashTranscriptExecution } from "../renderers/tool-execution.js";
import type { EditorSubmitScope } from "./scope.js";

const SUDO_PASSWORD_NOTICE =
	"[bash] this command needs your password (sudo or polkit), which a ! command cannot read. Press Ctrl+Z to suspend PanCode, run it as `sudo <command>` in your shell, then type fg to come back.\n";

/** Said once, on the line's own card and in its record. */
const leftRunningNote = (id: string): string =>
	`left running as ${id}; ${actionKeyLabel("pancode.status.toggle") ?? "Alt+U"} then x stops it; it ends with this session`;

export function createEditorBash(scope: EditorSubmitScope) {
	const { deps } = scope;
	const runEditorBash = (text: string): boolean => {
		const parsed = parseEditorBashCommand(text);
		if (!parsed) return false;
		if (scope.shuttingDown) return true;
		const { kind } = deps.chat.turnPhase();
		if (kind !== "idle") {
			deps.io.stderr(
				kind === "settling"
					? "[bash] the last turn is still settling. Press Enter again in a moment.\n"
					: "[bash] response in progress. Press Esc to cancel the active run before running a local command.\n",
			);
			return true;
		}
		if (scope.activeEditorBash) {
			deps.io.stderr("[bash] command already running. Press Esc to cancel it first.\n");
			return true;
		}
		const abort = new AbortController();
		scope.activeEditorBash = abort;
		deps.recordFeature?.("!");
		let parentTurnId: string | null = null;
		try {
			deps.sessionTranscript.ensureSessionForLocalEntry();
			parentTurnId = deps.session?.leafId() ?? null;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			deps.io.stderr(`[bash] session setup failed: ${msg}\n`);
			scope.activeEditorBash = null;
			return true;
		}
		deps.returnToLiveEdge?.();
		const work = deps.backgroundWork;
		const startedAt = performance.now();
		const execution: BashTranscriptExecution = {
			command: parsed.command,
			output: "",
			running: true,
			totalBytes: 0,
			excludeFromContext: parsed.excludeFromContext,
		};
		let stopRequestedAt: number | null = null;
		/** What the line left running, by its id, until that ends; its card goes on showing what it prints. */
		let leftRunning: string | null = null;
		scope.markEditorBashStop = () => {
			stopRequestedAt ??= performance.now();
		};
		deps.chatPanel.appendReplayBlock(
			(width, detail, unbounded) =>
				renderBashTranscriptExecution(
					{
						...execution,
						...(execution.running ? { elapsedMs: Math.max(0, performance.now() - startedAt) } : {}),
						...(execution.running && stopRequestedAt !== null
							? { stopWaitMs: Math.max(0, performance.now() - stopRequestedAt) }
							: {}),
					},
					width,
					undefined,
					{ detail, ...(unbounded ? { unbounded } : {}) },
				),
			() => execution.running || leftRunning !== null,
		);
		deps.ui.requestRender();

		const settleLeftRunning = (id: string, rest: Promise<{ result: BashCommandResult; output: string }>): void => {
			const settle = (result: ToolResult): void => {
				leftRunning = null;
				work?.settleShell(id, result);
				// The operator is told it ended and reads it on its card, so nothing is left to collect.
				work?.collect(id);
				deps.ui.requestRender();
			};
			rest.then(
				({ result, output }) => {
					execution.output = withNotes(output, [leftRunningNote(id)]);
					execution.truncated = result.outputCapped;
					// The shell that could have read the command's exit code is gone.
					settle({ kind: "ok", output, details: { exitCode: null, aborted: result.aborted } });
				},
				(err) => settle({ kind: "error", message: err instanceof Error ? err.message : String(err) }),
			);
		};

		deps.onLocalBashRunning?.(true, parsed.command);
		let settlement!: Promise<void>;
		settlement = (async () => {
			try {
				const {
					result,
					entry: input,
					unlabeled,
					rest,
				} = await runOperatorShellLine({
					command: parsed.command,
					cwd: deps.getCwd?.() ?? process.cwd(),
					excludeFromContext: parsed.excludeFromContext,
					parentTurnId,
					signal: abort.signal,
					onUpdate: (progress) => {
						const output = combineLiveBashOutput(progress);
						execution.output = leftRunning === null ? output : withNotes(output, [leftRunningNote(leftRunning)]);
						execution.totalBytes = progress.outputBytes;
						deps.ui.requestRender();
					},
					...(deps.labelOperatorCommand ? { label: deps.labelOperatorCommand } : {}),
					...(deps.runBash ? { runBash: deps.runBash } : {}),
					...(work
						? {
								onLeftRunning: (excluded: boolean) => {
									leftRunning = work.startShell({
										sessionId: deps.session?.current()?.id ?? null,
										command: parsed.command,
										operator: excluded ? "private" : "shared",
										readLiveOutput: () => ({ output: execution.output, outputBytes: execution.totalBytes ?? 0 }),
										abort: () => abort.abort(),
									}).id;
									return leftRunningNote(leftRunning);
								},
							}
						: {}),
				});
				if (rest !== undefined && leftRunning !== null) settleLeftRunning(leftRunning, rest);
				if (unlabeled !== null) deps.io.stderr(`[bash] output kept out of context: ${unlabeled}\n`);
				if (deps.session?.current()) deps.beforeShellEntryRecorded?.();
				const entry = deps.session?.current()
					? deps.session.appendEntry(input)
					: ({
							...input,
							turnId: "local-bash-preview",
							timestamp: deps.nowIso?.() ?? new Date().toISOString(),
						} as SessionEntry);
				if (entry.kind === "bashExecution") {
					deps.onLocalEntry?.(entry);
					execution.output = entry.output;
					execution.running = false;
					if (stopRequestedAt !== null) execution.stopWaitMs = Math.max(0, performance.now() - stopRequestedAt);
					execution.exitCode = entry.exitCode;
					execution.cancelled = entry.cancelled;
					execution.truncated = entry.truncated;
					execution.fullOutputPath = entry.fullOutputPath;
					// The record is masked, so a credential it hides changes its size. Only a capped run has bytes the card cannot show.
					execution.totalBytes = entry.truncated
						? Math.max(execution.totalBytes ?? 0, Buffer.byteLength(combineSafeOutput(result), "utf8"))
						: Buffer.byteLength(entry.output, "utf8");
					if (
						process.platform !== "win32" &&
						result.exitCode !== null &&
						result.exitCode !== 0 &&
						!result.aborted &&
						!result.timedOut &&
						SUDO_PASSWORD_FAILURE.test(entry.output)
					) {
						deps.io.stderr(SUDO_PASSWORD_NOTICE);
					}
				}
				// `parentTurnId` was the leaf when the command started and stays the
				// entry's anchor. The chat leaf is a different question: a prompt
				// may have landed while the command ran, so restore the leaf the
				// session has now, not the one captured then. Restoring the stale
				// one would wedge every later submit on a parent that is no longer
				// the leaf. The refresh resets the chat loop, which aborts a live
				// turn, so a turn that started during the line finishes first.
				const refresh = () => deps.sessionTranscript.refreshChatContextFromSession(deps.session?.leafId() ?? parentTurnId);
				if (deps.chat.turnPhase().kind === "idle") refresh();
				else
					void (async () => {
						while (deps.chat.turnPhase().kind !== "idle") await deps.chat.whenIdle();
						if (!scope.shuttingDown) refresh();
					})().catch((err) => {
						deps.io.stderr(`[bash] context refresh failed: ${err instanceof Error ? err.message : String(err)}\n`);
					});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				execution.running = false;
				execution.error = msg;
				deps.io.stderr(`[bash] ${msg}\n`);
			} finally {
				deps.onLocalBashRunning?.(false, parsed.command, {
					command: parsed.command,
					exitCode: typeof execution.exitCode === "number" ? execution.exitCode : null,
					cancelled: execution.cancelled === true,
					killed: execution.cancelled === true && /^\[command terminated by SIGKILL\]$/mu.test(execution.output),
					error: execution.error !== undefined,
				});
				if (scope.activeEditorBash === abort) {
					scope.activeEditorBash = null;
					scope.markEditorBashStop = null;
				}
				if (scope.activeEditorBashSettlement === settlement) scope.activeEditorBashSettlement = null;
				deps.ui.requestRender();
			}
		})();
		scope.activeEditorBashSettlement = settlement;
		return true;
	};

	return { runEditorBash };
}
