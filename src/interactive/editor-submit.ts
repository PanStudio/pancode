// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { runBashCommand } from "../core/bash-exec.js";
import { type ExternalEditResult, editTextExternally, resolveExternalEditor } from "../core/external-editor.js";
import type { PendingSkillRequest } from "../core/skill-activation.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { SessionContract, SessionEntry } from "../domains/session/index.js";
import type { ChatLoop, QueuedChatMessage } from "../session-control/chat-loop.js";
import type { RunIo, SlashCommand, SlashCommandDispatchResult } from "../session-control/slash-command-types.js";
import { parseSlashCommand } from "../session-control/slash-commands.js";
import type { ChatPanel } from "./chat-panel.js";
import { parseEditorBashCommand, unguardPastedEditorOperator } from "./editor-bash.js";
import {
	formatSteerCandidates,
	parseEditorSteerMention,
	type RunningDispatchRef,
	resolveSteerTarget,
	steerDraftToken,
} from "./editor-steer.js";
import { createEditorBash } from "./editor-submit/bash.js";
import { createEditorInterrupt } from "./editor-submit/interrupt.js";
import type { EditorSubmitScope } from "./editor-submit/scope.js";
import type { ShellSettlement } from "./footer/widgets.js";
import type { ChatDraft } from "./interactive-slash-runtime.js";

export const RESTORED_DRAFT_NOTICE = "Back in the composer, not sent. A / or ! command first keeps it aside.";

/** Existing bash TERM-to-KILL grace (5s), plus settlement and session append. */
export const EDITOR_BASH_SHUTDOWN_MS = 6000;

/**
 * Command shapes whose text is put back in the editor after the parser rejects
 * them.
 *
 * The terminal engine empties the editor inside its own submit path before
 * `onSubmit` runs, so the text is already gone by the time the notice is
 * written. A command that exists and was called wrong is worth restoring: the
 * operator can see which flag the usage line is complaining about and fix that
 * one token.
 *
 * `unknown-command` cannot be decided here: a prompt template can still claim
 * it during dispatch. Its post-dispatch verdict is handled at the call site.
 *
 * A command that ran and failed has done work, and chat text belongs to the
 * transcript, so both also leave the line empty.
 */
function isRejectedCommand(command: SlashCommand): boolean {
	return command.kind === "usage-error";
}

export interface EditorSubmitExpansion {
	text: string;
	images: ReadonlyArray<unknown>;
	/** Paths the draft referenced inline; the idle path hands them to the chat loop for rule scoping. */
	workingContextPaths?: ReadonlyArray<string>;
	/** Skill requests parsed out of the draft; the idle path hands them to the chat loop as the pending-skill policy. */
	pendingSkillRequests?: ReadonlyArray<PendingSkillRequest>;
	/** The typed line the transcript paints instead of `text`; see `SubmitExpansion.display`. */
	display?: { text: string; note?: string };
	/** A prompt template's `allowed-tools`; see `SubmitExpansion.constraints`. */
	constraints?: TurnConstraints;
	/** See `SubmitExpansion.template`. */
	template?: string;
	/** See `SubmitExpansion.mcpPrompt`. */
	mcpPrompt?: string;
	/** See `SubmitExpansion.promptRefusal`. */
	promptRefusal?: string;
}

interface EditorSubmitEditor {
	getText(): string;
	/** Draft spelling for an immediate send, including any editor provenance envelope. */
	getTextForSubmit(): string;
	getExpandedText?(): string;
	readonly draftRevision?: number;
	setLiteralText?(text: string): void;
	/** Literal text that came back from the queue, which the next command must not append to. */
	setRestoredText?(text: string): void;
	setText(text: string): void;
	/** Confirm an open autocomplete menu before an Alt+S interrupt sends a partial draft. */
	confirmAutocomplete?(): "none" | "applied" | "submit";
	/** The worker a just-submitted line was addressed to from Fleet Runs, when `target` is that hidden address. */
	sentSteerAgent?(target: string): string | null;
	addToHistory(text: string): void;
}

interface EditorSubmitUi {
	start(): void;
	stop(): void;
	requestRender(force?: boolean): void;
}

type EditorSubmitChat = Pick<
	ChatLoop,
	| "discoverOperatorEgg"
	| "clearQueuedFollowUps"
	| "interruptRefusal"
	| "isStreaming"
	| "queueEntries"
	| "removeQueuedEntry"
	| "runningToolCalls"
	| "submit"
	| "whenSettled"
> &
	Partial<Pick<ChatLoop, "resumeAutonomy" | "takeQueuedBatch">>;

/** What the operator chose when a send-now found a tool still running. */
type SendNowChoice = "stop" | "wait" | "cancelled";
type EditorSubmitDispatch = Pick<DispatchContract, "snapshot" | "steer">;
type EditorSubmitSession = Pick<SessionContract, "appendEntry" | "current" | "leafId">;

interface EditorSubmitSessionTranscript {
	ensureSessionForLocalEntry(): void;
	refreshChatContextFromSession(leafTurnId: string | null): void;
}

export interface EditorSubmitDeps {
	askEgg?: import("../tools/ask-user.js").AskUserHandler;
	/** Opens the arcade egg when the text is its trigger phrase; true means the text was consumed. */
	arcadeEgg?: (text: string) => boolean;
	onLocalEntry?: (entry: SessionEntry) => void;
	onLocalBashRunning?: (running: boolean, command?: string, settled?: ShellSettlement) => void;
	onLocalBashCancelling?: () => void;
	/** A steer was handed to a worker's queue; the transcript tracks it from here. */
	onSteerSent?: (run: RunningDispatchRef, text: string) => void;
	/** Note a harness feature the operator used, so its tip retires; see recordOperatorFeature. */
	recordFeature?: (feature: string) => void;
	/** Bring a fullscreen transcript back to its live edge before a local command's block lands. */
	returnToLiveEdge?: () => void;
	editor: EditorSubmitEditor;
	ui: EditorSubmitUi;
	io: RunIo;
	chat: EditorSubmitChat;
	dispatch: EditorSubmitDispatch;
	session?: EditorSubmitSession;
	sessionTranscript: EditorSubmitSessionTranscript;
	chatPanel: Pick<ChatPanel, "appendReplayBlock">;
	beforeSemanticBoundary?: (reason: string) => void;
	settleVisibleFrame?: (reason: string) => Promise<void>;
	dispatchCommand: (text: string, draft?: ChatDraft) => SlashCommandDispatchResult;
	dispatchCommandAsync?: (text: string, signal?: AbortSignal) => Promise<SlashCommandDispatchResult>;
	/** Idempotently collapses a fresh-session launchpad before any handler can append output. */
	collapseLaunchpadBeforeSubmit?: () => void;
	expandSubmit: (text: string) => Promise<EditorSubmitExpansion>;
	notify: (level: "info" | "warning" | "error", text: string, key: string) => void;
	/**
	 * A send-now while a tool call is running asks the operator whether to stop
	 * the tool or wait for it. Absent, the send-now stops it, as Esc would.
	 */
	askSendNow?: (runningTools: number) => Promise<SendNowChoice>;
	getCwd?: () => string;
	/**
	 * Labels the information-flow sources a `!` command names before its output
	 * joins the context. Returns why the label could not be recorded, and the
	 * output then stays out of context.
	 */
	labelOperatorCommand?: (command: string, cwd: string) => string | null;
	/** Runs before an operator shell line reaches the ledger, so a ledger fact can precede it. */
	beforeShellEntryRecorded?: () => void;
	runBash?: typeof runBashCommand;
	resolveEditor?: () => string | null;
	editExternally?: (initialText: string, command: string) => ExternalEditResult;
	nowIso?: () => string;
}

export interface EditorSubmitController {
	runEditorBash(text: string): boolean;
	openExternalEditorForInput(text?: string): boolean;
	handleEditorSteerMention(mention: { target: string; text: string }): boolean;
	submitEditorText(text: string): void;
	/** Admit an immutable boot record without reading or mutating the live draft. */
	admitCapturedText(text: string, signal?: AbortSignal): Promise<void>;
	/**
	 * Interrupt mode: cancel the active run and deliver the draft now. Idle, it
	 * is a plain send. The chat loop owns cancel → settle → submit and the two
	 * refusals (attached dispatch, parked permission ask), which degrade the
	 * message to next-slot delivery with a notice.
	 */
	/** `entry` names the queued entry `text` came from; it leaves the queue only when its prompt is sent. */
	interruptFromEditor(text?: string, entry?: QueuedChatMessage): void;
	restoreQueuedFollowUpsToEditor(): void;
	hasActiveEditorBash(): boolean;
	cancelActiveEditorBash(): boolean;
	/** Stop shell admission, cancel the owned command, and await its persisted result. */
	shutdownEditorBash(): Promise<void>;
}

type EditorSteerSubmission = "accepted" | "rejected";

/** Owns editor submission and the one local bash process attached to it. */
export function createEditorSubmitController(deps: EditorSubmitDeps): EditorSubmitController {
	const scope: EditorSubmitScope = {
		deps,
		shuttingDown: false,
		activeEditorBash: null,
		markEditorBashStop: null,
		activeEditorBashSettlement: null,
		get setLiteralText() {
			return setLiteralText;
		},
		get pendingDrafts() {
			return pendingDrafts;
		},
		get captureDraft() {
			return captureDraft;
		},
		get submitEditorText() {
			return submitEditorText;
		},
	};

	const { runEditorBash } = createEditorBash(scope);

	const setLiteralText = (text: string): void => {
		if (deps.editor.setLiteralText) deps.editor.setLiteralText(text);
		else deps.editor.setText(text);
	};
	const openExternalEditorForInput = (explicitText?: string): boolean => {
		const command = (deps.resolveEditor ?? resolveExternalEditor)();
		if (!command) {
			deps.io.stderr("[editor] no external editor configured; set VISUAL or EDITOR\n");
			return false;
		}
		const currentText =
			explicitText ?? deps.editor.getExpandedText?.() ?? unguardPastedEditorOperator(deps.editor.getTextForSubmit());
		let result: ExternalEditResult;
		try {
			deps.ui.stop();
			result = (deps.editExternally ?? editTextExternally)(currentText, command);
		} catch (error) {
			result = { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			deps.ui.start();
			deps.ui.requestRender(true);
		}
		if (result.ok) setLiteralText(result.text ?? "");
		else if (result.error) deps.io.stderr(`[editor] ${result.error}\n`);
		deps.ui.requestRender(true);
		return result.ok;
	};

	// A snapshot remains owned until expansion and admission finish. A second
	// press on that same snapshot is inert; a newer draft has its own identity.
	const pendingDrafts = new Set<string>();
	const captureDraft = () => {
		const text = deps.editor.getText();
		const revision = deps.editor.draftRevision;
		const key = JSON.stringify([revision, text]);
		return {
			key,
			owns: () => deps.editor.getText() === text && deps.editor.draftRevision === revision,
		};
	};

	const runningDispatchRefs = (): RunningDispatchRef[] => {
		try {
			return deps.dispatch.snapshot().running.map((run) => ({ runId: run.runId, agentId: run.agentId }));
		} catch {
			// Only the bare-address check reads this; without a fleet the line goes on as a prompt.
			return [];
		}
	};

	const submitEditorSteerMention = (mention: { target: string; text: string }): EditorSteerSubmission => {
		// A draft addressed from Fleet Runs never showed its run id, so its notices name the worker.
		const boardAgent = deps.editor.sentSteerAgent?.(mention.target) ?? null;
		const addressee = boardAgent ?? `@${mention.target}`;
		let running: RunningDispatchRef[] = [];
		try {
			running = deps.dispatch.snapshot().running.map((run) => ({
				runId: run.runId,
				agentId: run.agentId,
				...(run.outcomePhase === "queued" ? { queued: true } : {}),
			}));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			deps.notify(
				"error",
				`cannot resolve steer to ${addressee}: ${msg}; retry when Fleet Runs is available`,
				`steer:${mention.target}`,
			);
			return "rejected";
		}
		// The parser owns addressed syntax even after the last worker exits.
		// File completion quotes bare filenames that would otherwise match it.
		const resolution = resolveSteerTarget(mention.target, running);
		// The dispatch refuses guidance before a run starts, and its refusal names a run id the operator never saw.
		if (resolution.kind === "match" && resolution.run.queued === true) {
			deps.notify(
				"warning",
				`${resolution.run.agentId} is queued and can take a message once it starts`,
				`steer:${resolution.run.runId}`,
			);
			return "rejected";
		}
		if (resolution.kind === "match") {
			try {
				deps.dispatch.steer(resolution.run.runId, mention.text);
				deps.onSteerSent?.(resolution.run, mention.text);
				deps.notify(
					"info",
					`Message queued for ${resolution.run.agentId}, waiting for it to take it`,
					`steer:${resolution.run.runId}`,
				);
				return "accepted";
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				deps.notify(
					"error",
					boardAgent !== null
						? `${boardAgent} is not taking messages now, so this was not sent. Esc keeps your text as a draft for PanCode.`
						: `steer to ${addressee} failed: ${msg}`,
					`steer:${mention.target}`,
				);
				return "rejected";
			}
		}
		if (resolution.kind === "ambiguous") {
			deps.notify(
				"warning",
				`@${mention.target} matches ${resolution.candidates.length} runs: ${formatSteerCandidates(resolution.candidates)}; use a runId prefix`,
				`steer:${mention.target}`,
			);
			return "rejected";
		}
		if (boardAgent !== null) {
			deps.notify(
				"warning",
				`${boardAgent} already ended, so this was not sent. Esc keeps your text as a draft for PanCode.`,
				`steer:${mention.target}`,
			);
			return "rejected";
		}
		deps.notify(
			"warning",
			`no running dispatch matches @${mention.target}; running: ${formatSteerCandidates(running) || "none"}; choose an active target in Fleet Runs or remove the @target to send to the main agent`,
			`steer:${mention.target}`,
		);
		return "rejected";
	};

	const handleEditorSteerMention = (mention: { target: string; text: string }): boolean => {
		submitEditorSteerMention(mention);
		return true;
	};

	const restoreDraftIfEmpty = (literalText: string): void => {
		if (deps.editor.getText().trim().length === 0) setLiteralText(literalText);
	};

	// A chat line enters history only once its attachments expand; a cancelled
	// expansion returns it to the editor Pi cleared at Enter, unless the operator
	// has started another line since.
	const chatDraft = (literalText: string): ChatDraft => ({
		claimed: false,
		admitted: () => deps.editor.addToHistory(literalText),
		cancelled: () => {
			restoreDraftIfEmpty(literalText);
			deps.ui.requestRender();
		},
	});

	const submitEditorText = (text: string): void => {
		const literalText = unguardPastedEditorOperator(text);
		const trimmed = literalText.trim();
		if (trimmed.length === 0) {
			// Enter on an empty composer continues a paused yolo run (ob-yolo D6).
			if (deps.chat.resumeAutonomy?.() === true) deps.ui.requestRender();
			return;
		}
		// The arcade egg draws over the TUI and hands it back untouched, launchpad included.
		if (deps.arcadeEgg?.(literalText)) return;
		deps.collapseLaunchpadBeforeSubmit?.();
		// An @ mention of a path, not an @agent steer: the token has a / or a dot.
		if (/(?:^|\s)@[\w~-]*[./][\w./-]+/u.test(literalText)) deps.recordFeature?.("@");
		if (parseEditorBashCommand(text)) {
			if (!deps.chat.isStreaming() && !scope.activeEditorBash) {
				deps.editor.addToHistory(literalText);
				deps.editor.setText("");
			} else {
				// Pi Editor clears the buffer before invoking onSubmit. A command
				// refused by either admission guard is still a draft, so put it back
				// for the operator instead of silently discarding it.
				deps.editor.setText(literalText);
			}
			if (runEditorBash(text)) deps.ui.requestRender();
			return;
		}
		// A bare `@run-id` from the board with nothing typed would reach the model as
		// a prompt. A bare `@name` stays chat: only the exact run id is an address.
		const bareToken = steerDraftToken(trimmed);
		const addressed =
			bareToken === trimmed.slice(1) ? runningDispatchRefs().find((run) => run.runId === bareToken) : undefined;
		if (addressed) {
			const hidden = deps.editor.sentSteerAgent?.(addressed.runId) ?? null;
			deps.notify(
				"info",
				`Type the guidance for ${addressed.agentId}${hidden === null ? " after the address" : ""}, then Enter`,
				`steer:${addressed.runId}`,
			);
			deps.editor.setText(`${literalText.trimEnd()} `);
			deps.ui.requestRender();
			return;
		}
		// The same empty draft after its worker ended is still no prompt for the model.
		const endedAgent = bareToken === trimmed.slice(1) ? deps.editor.sentSteerAgent?.(bareToken) : null;
		if (endedAgent) {
			deps.notify(
				"warning",
				`${endedAgent} already ended, so there is nothing to send. Esc clears it.`,
				`steer:${bareToken}`,
			);
			deps.editor.setText(literalText);
			deps.ui.requestRender();
			return;
		}
		const steerMention = parseEditorSteerMention(trimmed);
		if (steerMention) {
			const hiddenAddress = deps.editor.sentSteerAgent?.(steerMention.target) ?? null;
			const submission = submitEditorSteerMention(steerMention);
			if (submission === "accepted") {
				deps.recordFeature?.("steer");
				// Recalled later, a line with a hidden address is just its words.
				deps.editor.addToHistory(hiddenAddress !== null ? steerMention.text : literalText);
				deps.editor.setText("");
			} else {
				// Resolution and dispatch failures are correctable rejections. Pi
				// has already cleared the editor, so explicitly restore the draft.
				deps.editor.setText(literalText);
			}
			deps.ui.requestRender();
			return;
		}
		// Explicit blank arguments must reach the parser before trimming (#443).
		const command = parseSlashCommand(literalText);
		// A typed command asks for what comes next as a prompt does, so a fullscreen view scrolled up returns to where
		// its notice lands; a prompt (`unknown`) decides that itself, because a steer keeps the view.
		if (command.kind !== "unknown") deps.returnToLiveEdge?.();
		if (isRejectedCommand(command)) {
			deps.editor.setText(literalText);
			deps.dispatchCommand(literalText);
		} else if (command.kind === "unknown-command") {
			const draft = chatDraft(literalText);
			const result = deps.dispatchCommand(literalText, draft);
			if (result === "rejected") {
				deps.editor.setText(literalText);
			} else {
				if (!draft.claimed) deps.editor.addToHistory(literalText);
				deps.editor.setText("");
			}
		} else {
			const draft = chatDraft(literalText);
			deps.editor.setText("");
			deps.dispatchCommand(literalText, draft);
			if (!draft.claimed) deps.editor.addToHistory(literalText);
		}
		deps.ui.requestRender();
	};

	const awaitWithAbort = async (promise: Promise<void>, signal?: AbortSignal): Promise<void> => {
		if (!signal) return await promise;
		signal.throwIfAborted();
		let abort: (() => void) | null = null;
		try {
			await Promise.race([
				promise,
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
					signal.addEventListener("abort", abort, { once: true });
				}),
			]);
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
		}
	};

	const admitCapturedText = async (text: string, signal?: AbortSignal): Promise<void> => {
		const literalText = unguardPastedEditorOperator(text);
		const trimmed = literalText.trim();
		if (trimmed.length === 0) return;
		if (scope.shuttingDown) throw new Error("editor is shutting down");
		signal?.throwIfAborted();
		deps.collapseLaunchpadBeforeSubmit?.();
		if (parseEditorBashCommand(text)) {
			while (deps.chat.isStreaming()) await awaitWithAbort(deps.chat.whenSettled(), signal);
			while (scope.activeEditorBashSettlement) await awaitWithAbort(scope.activeEditorBashSettlement, signal);
			signal?.throwIfAborted();
			if (scope.shuttingDown) throw new Error("editor is shutting down");
			deps.editor.addToHistory(literalText);
			runEditorBash(text);
			deps.ui.requestRender();
			return;
		}
		const steerMention = parseEditorSteerMention(trimmed);
		if (steerMention) {
			const submission = submitEditorSteerMention(steerMention);
			if (submission === "rejected") {
				restoreDraftIfEmpty(literalText);
				deps.ui.requestRender();
				throw new Error("queued boot steer was not admitted; preserving it for recovery");
			}
			deps.recordFeature?.("steer");
			deps.editor.addToHistory(literalText);
			deps.ui.requestRender();
			return;
		}
		const command = parseSlashCommand(literalText);
		signal?.throwIfAborted();
		let result: SlashCommandDispatchResult;
		try {
			result = deps.dispatchCommandAsync
				? await deps.dispatchCommandAsync(literalText, signal)
				: deps.dispatchCommand(literalText);
		} catch (error) {
			if (!signal?.aborted) {
				restoreDraftIfEmpty(literalText);
				deps.ui.requestRender();
			}
			throw error;
		}
		if (isRejectedCommand(command) || (command.kind === "unknown-command" && result === "rejected")) {
			restoreDraftIfEmpty(literalText);
			deps.ui.requestRender();
			throw new Error("queued boot command needs correction; preserving it for recovery");
		}
		deps.editor.addToHistory(literalText);
		deps.ui.requestRender();
	};

	const { interruptFromEditor } = createEditorInterrupt(scope);

	const restoreQueuedFollowUpsToEditor = (): void => {
		const restored = deps.chat.clearQueuedFollowUps();
		if (restored.length === 0) {
			deps.notify("info", "nothing is queued to restore", "queue:empty");
			return;
		}
		const currentText = deps.editor.getExpandedText?.() ?? deps.editor.getText();
		const queuedText = restored.join("\n\n");
		const text = [queuedText, currentText].filter((part) => part.trim().length > 0).join("\n\n");
		if (deps.editor.setRestoredText) deps.editor.setRestoredText(text);
		else setLiteralText(text);
		deps.notify("info", RESTORED_DRAFT_NOTICE, "queue:restored");
		deps.ui.requestRender();
	};

	return {
		runEditorBash,
		openExternalEditorForInput,
		handleEditorSteerMention,
		submitEditorText,
		admitCapturedText,
		interruptFromEditor,
		restoreQueuedFollowUpsToEditor,
		hasActiveEditorBash: () => scope.activeEditorBash !== null,
		shutdownEditorBash: async () => {
			scope.shuttingDown = true;
			scope.activeEditorBash?.abort();
			await scope.activeEditorBashSettlement;
		},
		cancelActiveEditorBash: () => {
			if (!scope.activeEditorBash) return false;
			deps.onLocalBashCancelling?.();
			scope.markEditorBashStop?.();
			scope.activeEditorBash.abort();
			return true;
		},
	};
}
