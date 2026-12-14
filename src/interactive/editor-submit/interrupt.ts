// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The editor's send-now stage: delivers a draft, or the head of the queue, as an interrupt of the
 * active run, refusing what a send-now cannot carry.
 */

import type { QueuedChatMessage } from "../../session-control/chat-loop.js";
import { parseSlashCommand } from "../../session-control/slash-commands.js";
import { unguardPastedEditorOperator } from "../editor-bash.js";
import type { EditorSubmitDeps, EditorSubmitExpansion } from "../editor-submit.js";

export function createEditorInterrupt(deps: EditorSubmitDeps, submitEditorText: (text: string) => void) {
	const { editor } = deps;
	const pending = new Set<number | string>();
	const captureDraft = () => {
		const text = editor.getText();
		const revision = editor.draftRevision;
		return { revision, owns: () => editor.draftRevision === revision && editor.getText() === text };
	};
	/**
	 * A slash command is not chat text. Queued or sent as an interrupt it would
	 * reach the model as a literal "/new" and never run, so while a run is active
	 * it is refused with a notice and the draft stays in the editor (flywheel p7/A2).
	 */
	const refuseBusyCommand = (text: string, via: string): boolean => {
		const kind = parseSlashCommand(text).kind;
		if (kind === "unknown" || kind === "empty" || kind === "unknown-command") return false;
		deps.notify(
			"warning",
			`${text.split(/\s+/u)[0]} is a command, so ${via} cannot hold it for after the run; press Enter to run it now, which cancels the active run`,
			"command:busy",
		);
		return true;
	};

	/** A `/name` send-now line that expanded to nothing, with what Enter would have said about it. */
	const unresolvedSlashCommand = (text: string, submitted: EditorSubmitExpansion): string | null => {
		const command = parseSlashCommand(text);
		if (command.kind !== "unknown-command" || submitted.template !== undefined || submitted.mcpPrompt !== undefined)
			return null;
		return (
			submitted.promptRefusal ??
			`/${command.token} is not a prompt template, so a send-now cannot send it; press Enter to run it as a command`
		);
	};

	const interruptFromEditor = (entry?: QueuedChatMessage): void => {
		if (!entry && editor.confirmAutocomplete() === "applied") {
			deps.ui.requestRender();
			return;
		}
		const streaming = deps.chat.isStreaming();
		const text = entry ? "" : editor.getTextForSubmit();
		let flushed = entry;
		const flushQueue = !entry && text.length === 0;
		if (flushQueue) {
			// An empty draft with a queue means "send the queue now", running or held
			// after a stop (#447): the leading run of operator entries becomes one
			// framed fresh prompt, so all of them reach the first model call together.
			// Only the head is flushed, never mail queued behind it: a peer's prompt at the head is not the operator's
			// to send as their own, so nothing is sent.
			const first = deps.chat.queueEntries()[0];
			if (!first || first.origin !== undefined) return;
			const refusal = deps.chat.interruptRefusal();
			if (refusal !== null) {
				deps.notify("warning", `send now refused: ${refusal}`, "steer:refused");
				return;
			}
			flushed = first;
		}
		if (streaming && !flushed && refuseBusyCommand(text, "a send-now")) return;
		if (!streaming && !flushed) {
			submitEditorText(editor.addressSubmission(text));
			deps.ui.requestRender();
			return;
		}
		const snapshot = captureDraft();
		const key = flushed?.id ?? snapshot.revision;
		if (pending.has(key)) return;
		pending.add(key);
		const literal = unguardPastedEditorOperator(text);
		void (async () => {
			if (!flushed && (deps.arcadeEgg?.(literal) || (await deps.chat.discoverOperatorEgg?.(literal, deps.askEgg)))) {
				if (snapshot.owns()) editor.setText("");
				return;
			}
			// A queued entry is already expanded. Its bytes, display and paths travel together.
			const submitted: EditorSubmitExpansion = flushed
				? {
						text: flushed.text,
						images: [],
						...(flushed.display ? { display: flushed.display } : {}),
						...(flushed.referencedPaths ? { workingContextPaths: flushed.referencedPaths } : {}),
						...(flushed.constraints ? { constraints: flushed.constraints } : {}),
					}
				: await deps.expandSubmit(literal);
			if (submitted.images.length > 0) {
				deps.io.stderr("[interrupt] image references cannot be sent while a response is streaming\n");
				return;
			}
			// Enter answers a `/name` that runs nothing with a notice and keeps the
			// draft; a send-now must not hand the same literal line to the model, where
			// an extension hook would read it as the command it names (WTF-P, 2026-11-15).
			const unresolved = !flushed ? unresolvedSlashCommand(literal, submitted) : null;
			if (unresolved !== null) {
				deps.notify("warning", unresolved, "command:busy");
				deps.ui.requestRender();
				return;
			}
			// Cancelling the dialog must leave the cursor, paste registry and history intact.
			const running = deps.chat.runningToolCalls();
			const choice =
				running > 0 && deps.askSendNow && deps.chat.interruptRefusal() === null ? await deps.askSendNow(running) : "stop";
			if (choice === "cancelled") return;
			if (!flushed) editor.addToHistory(literal);
			// The queue stays queued: a send-now does not undo what the operator
			// already asked for. Held through the cancel, it lands at the new run's
			// first slot (or with its first model call, for a flush).
			// A queued entry sent from the navigator leaves the composer alone: a draft there is other work.
			let cleared: ReturnType<typeof captureDraft> | undefined;
			if (!flushed && snapshot.owns()) {
				editor.setText("");
				cleared = captureDraft();
			}
			deps.ui.requestRender();
			// Put the draft back only into the editor this send-now emptied; a
			// draft the operator started since is theirs.
			const restoreDraft = (): void => {
				if (cleared?.owns()) editor.setLiteralText(literal);
				deps.ui.requestRender();
			};
			// A submission that settles without admitting or queueing (a refusal, an Esc during the
			// prior run's cancel wait, or a failed preflight) restores the draft if the editor is still empty.
			let refused = false;
			let settled: "pending" | "admitted" | "queued" = "pending";
			const localGrant = deps.chat.attach?.checkLocalInputGrant();
			if (localGrant !== undefined && !localGrant.ok) {
				restoreDraft();
				deps.notify("warning", `Input control is held elsewhere: ${localGrant.reason}`, "control:not-holder");
				return;
			}
			const paths = submitted.workingContextPaths ?? [];
			const skillRequests = submitted.pendingSkillRequests ?? [];
			const common = {
				...(submitted.display ? { display: submitted.display } : {}),
				...(paths.length > 0 ? { workingContextPaths: paths } : {}),
				...(skillRequests.length > 0 ? { pendingSkillRequests: skillRequests } : {}),
				...(submitted.constraints ? { constraints: submitted.constraints } : {}),
				...(localGrant?.ok === true && deps.chat.attach !== undefined
					? {
							isAdmissionCurrent: () => deps.chat.attach?.checkInputGrant(localGrant.linkId, localGrant.grantId).ok === true,
						}
					: {}),
				onRefused: () => {
					refused = true;
				},
				onQueued: () => {
					settled = "queued";
				},
				onAdmitted: () => {
					settled = "admitted";
				},
			};
			if (choice === "wait") {
				// The choice promises the head of the queue, whichever slot a queued entry was in. An empty-draft flush sends
				// only the head the operator confirmed: one that changed while the dialog was open leaves the queue as it is.
				if (flushQueue && flushed && deps.chat.queueEntries()[0]?.id !== flushed.id) return;
				const taken = flushed ? deps.chat.removeQueuedEntry(flushed.id, "sent-now") : null;
				if (flushed && taken === null) return;
				deps.beforeSemanticBoundary?.("send-now-wait");
				try {
					await deps.chat.submit(submitted.text, { ...common, queueFront: true, ...(taken ? { queued: taken } : {}) });
				} catch (err) {
					if (settled === "pending") restoreDraft();
					throw err;
				}
				if (refused || settled === "pending") restoreDraft();
				else
					deps.notify("info", "queued ahead of everything else; it lands as soon as the running tool returns", "steer:wait");
				return;
			}
			// An interrupt is a fresh prompt, so it carries what the idle path
			// carries: the launchpad collapse and the expansion's working-context
			// paths and pending skill requests; the turn counts when its run starts.
			// Only images stay behind, rejected above, as they are for a follow-up.
			// Taken only now: until here an entry the operator kept stays where it was,
			// and from here the chat loop returns it if the prompt never starts (#447).
			// An empty-draft flush takes the leading operator run as one framed prompt.
			// It must still be the head the operator confirmed: one that drained or changed while a dialog was open sends
			// nothing, and the flushed entry is never pulled out from behind a peer that arrived ahead of it.
			let batch: ReturnType<NonNullable<typeof deps.chat.takeQueuedBatch>> = null;
			let taken: QueuedChatMessage | null = null;
			if (flushQueue && flushed !== undefined) {
				if (flushed.constraints === undefined) {
					batch = deps.chat.takeQueuedBatch?.(flushed.id) ?? null;
					if (batch === null) return;
				} else {
					if (deps.chat.queueEntries()[0]?.id !== flushed.id) return;
					taken = deps.chat.removeQueuedEntry(flushed.id, "sent-now");
				}
			} else if (flushed) taken = deps.chat.removeQueuedEntry(flushed.id, "sent-now");
			if (flushed && batch === null && taken === null) return;
			deps.collapseLaunchpadBeforeSubmit?.();
			deps.beforeSemanticBoundary?.("interrupt-submit");
			if (batch !== null) {
				const batchPaths = [...new Set(batch.entries.flatMap((queued) => queued.referencedPaths ?? []))];
				await deps.chat.submit(batch.renderedText, {
					steering: "interrupt",
					queuedBatch: batch,
					display: { text: batch.displayText },
					...(batchPaths.length > 0 ? { workingContextPaths: batchPaths } : {}),
					onRefused: () => {
						refused = true;
					},
				});
			} else {
				try {
					await deps.chat.submit(submitted.text, {
						steering: "interrupt",
						...common,
						...(taken ? { queued: taken } : {}),
					});
				} catch (err) {
					if (settled === "pending") restoreDraft();
					throw err;
				}
			}
			if (refused || settled === "pending") restoreDraft();
			await deps.settleVisibleFrame?.("interrupt-submit-return");
		})()
			.catch((err) => {
				// A cancelled attachment read sent nothing and left the draft in the editor.
				if (err instanceof Error && err.name === "AbortError") return;
				const msg = err instanceof Error ? err.message : String(err);
				deps.io.stderr(`[interrupt] ${msg}\n`);
			})
			.finally(() => pending.delete(key));
	};

	return { interruptFromEditor };
}
