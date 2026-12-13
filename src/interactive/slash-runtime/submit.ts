// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The slash runtime's submit stage: one expanded operator turn into the chat loop, the feature note a slash command
 * records, and the chat admission that expands a line, installs a missing skill and submits it.
 */

import { installSkill } from "../../domains/hub/skills/marketplace.js";
import { parseSlashCommand } from "../../session-control/slash-commands.js";
import { dispatchSlashCommand } from "../../session-control/slash-dispatch.js";
import type { UserTurnStatus } from "../chat-transcript-model.js";
import { appendOperatorAside } from "../command-output.js";
import type { ChatDraft, InteractiveSlashSubmitExpansion } from "../interactive-slash-runtime.js";
import type { SubmitPhase } from "../render-trace.js";
import type { SlashRuntimeScope } from "./scope.js";

/** A cancelled `@path` expansion rejects with its signal's AbortError. */
function isAbortError(err: unknown): boolean {
	return err instanceof Error && err.name === "AbortError";
}

/** An operator `/skill` keeps the line they typed for its prompt row. */
function typedSkillLine(sub: InteractiveSlashSubmitExpansion, typed: string): InteractiveSlashSubmitExpansion {
	if (sub.display !== undefined || !sub.pendingSkillRequests.some((request) => request.source === "slash-command"))
		return sub;
	return { ...sub, display: { text: typed.trim() } };
}

export function createSlashSubmit(scope: Pick<SlashRuntimeScope, "deps" | "cwd" | "context">) {
	const { deps, cwd } = scope;
	let submitSequence = 0;
	/** One expanded operator turn into the chat loop: record it, paint it, submit it. */
	const submitExpanded = (
		sub: InteractiveSlashSubmitExpansion,
		awaitAdmission = false,
		captured = false,
		draft?: string,
		submitSeq = ++submitSequence,
		capturedGrant?: { readonly linkId: string; readonly grantId: string },
	): Promise<void> => {
		const stamp = (phase: SubmitPhase): void => deps.onSubmitPhase?.(submitSeq, phase);
		// Preserve the original grant captured before async expansion/install so A-B-A control transfer cannot reuse a fresh grant.
		const localGrant =
			capturedGrant !== undefined
				? deps.chat.attach?.checkInputGrant(capturedGrant.linkId, capturedGrant.grantId)
				: deps.chat.attach?.checkLocalInputGrant();
		if (localGrant !== undefined && !localGrant.ok) {
			if (draft !== undefined) deps.restoreRefusedDraft?.(draft);
			scope.context.notice("warn", `Input control is held elsewhere: ${localGrant.reason}`);
			deps.requestRender();
			return Promise.resolve();
		}
		try {
			// Enter while streaming becomes a steer inside chat.submit. The
			// queue panel shows it until the engine injects it, and the
			// injection emits queued_user_turn, which is when the transcript
			// renders it. Appending here too showed the text twice and at
			// the wrong point in the turn's order.
			const willQueue = deps.chat.isStreaming();
			// A new prompt is the operator asking for what comes next, so the view
			// returns to where it writes. A steer corrects the live run and keeps a
			// view the operator scrolled up to read earlier output where it is.
			if (!willQueue) deps.returnToLiveEdge?.();
			if (willQueue && !captured) deps.recordFeature?.("steer");
			deps.refreshFooter();
			// The row is painted now, so the operator sees their prompt land, but
			// it is marked pending until the durable append at admission: nothing
			// is in the ledger yet, and a refused preflight must not leave a row
			// that reads like a committed turn (issue #251).
			let rowStatus: UserTurnStatus = "pending";
			let settled: "pending" | "admitted" | "queued" = "pending";
			let draftRestored: boolean | undefined;
			// Restore at most once so a constrained-turn `onRefused` and the settlement `finally` never double-restore.
			const restoreDraftOnce = (): boolean => {
				if (draftRestored !== undefined) return draftRestored;
				draftRestored = draft !== undefined && deps.restoreRefusedDraft?.(draft) === true;
				return draftRestored;
			};
			if (!willQueue) {
				deps.chatPanel.appendUser(sub.display?.text ?? sub.text, () => rowStatus);
				if (sub.display?.note !== undefined) {
					appendOperatorAside(sub.display.note, {
						appendReplayBlock: (renderBlock) =>
							deps.chatPanel.appendReplayBlock(
								(width, detail, unbounded) => (rowStatus === "queued" ? [] : renderBlock(width, detail, unbounded)),
								() => rowStatus === "pending",
							),
						requestRender: deps.requestRender,
					});
				}
			}
			deps.requestRender();
			stamp("prompt-appended");
			let acknowledgeAdmission = (): void => {};
			const admitted = new Promise<void>((resolve) => {
				acknowledgeAdmission = resolve;
			});
			const turn = deps.chat.submit(sub.text, {
				...(sub.display ? { display: sub.display } : {}),
				...(sub.images.length > 0 ? { images: sub.images } : {}),
				...(sub.workingContextPaths.length > 0 ? { workingContextPaths: sub.workingContextPaths } : {}),
				...(sub.pendingSkillRequests.length > 0 ? { pendingSkillRequests: sub.pendingSkillRequests } : {}),
				// A template typed while a run streams waits in the queue and starts as its own turn at the settle.
				...(sub.constraints ? { constraints: sub.constraints, queueConstrainedTurn: true } : {}),
				// A captured boot record joins the live turn's FIFO follow-up queue so
				// records keep their order as separate turns. Enter while streaming is
				// the operator correcting the run, so it rides the next steering slot;
				// queuing it for the end of the turn left steers undelivered through a
				// run whose tool loop never ended.
				...(captured && willQueue ? { steering: "end-of-turn" as const } : {}),
				...(!willQueue
					? {
							onPreparationVisible: async () => {
								stamp("preparation-start");
								deps.beforeSemanticSubmit?.();
								await deps.settleVisibleFrame?.("submit-preparing");
								stamp("preparation-commit");
							},
						}
					: {}),
				// Enter cleared the editor before this constrained turn was refused
				// for the live run; the operator keeps the line to resend.
				...(draft !== undefined && deps.restoreRefusedDraft
					? {
							onRefused: () => {
								restoreDraftOnce();
							},
						}
					: {}),
				...(localGrant?.ok === true && deps.chat.attach !== undefined
					? {
							isAdmissionCurrent: () => deps.chat.attach?.checkInputGrant(localGrant.linkId, localGrant.grantId).ok === true,
						}
					: {}),
				onQueued: () => {
					settled = "queued";
					if (!willQueue) rowStatus = "queued";
					deps.requestRender();
				},
				onAdmitted: () => {
					stamp("admission");
					settled = "admitted";
					if (!willQueue) rowStatus = "committed";
					deps.requestRender();
					if (awaitAdmission) acknowledgeAdmission();
				},
			});
			const settlement = turn
				.then(() => deps.settleVisibleFrame?.("submit-return"))
				.catch((err) => {
					const msg = err instanceof Error ? err.message : String(err);
					deps.io.stderr(`[interactive] chat failed: ${msg}\n`);
				})
				.finally(() => {
					// Settlement without admission or queueing is a real refusal: restore the
					// draft when the editor is empty and tell the operator where the text is.
					if (settled === "pending") {
						const restored = restoreDraftOnce();
						if (!willQueue) rowStatus = restored ? "refused-restored" : "refused";
					}
					deps.requestRender();
				});
			return awaitAdmission ? Promise.race([admitted, settlement]) : settlement;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			deps.io.stderr(`[interactive] chat failed: ${msg}\n`);
			deps.requestRender();
			return Promise.resolve();
		}
	};

	/** `/context init` counts as its own feature; every other command by its name. */
	const recordSlashFeature = (text: string): void => {
		if (!deps.recordFeature) return;
		const match = /^\s*\/([a-z][\w-]*)(?:\s+(\S+))?/u.exec(text);
		if (!match?.[1]) return;
		deps.recordFeature(match[1] === "context" && match[2] === "init" ? "/context init" : `/${match[1]}`);
	};

	const admitChat = async (
		text: string,
		signal?: AbortSignal,
		captured = false,
		operatorText?: string,
		draft?: ChatDraft,
	): Promise<void> => {
		const submitSeq = ++submitSequence;
		deps.onSubmitPhase?.(submitSeq, "enter");
		let draftSettled = false;
		const admitDraft = (): void => {
			if (draftSettled) return;
			draftSettled = true;
			draft?.admitted();
		};
		try {
			signal?.throwIfAborted();
			const preGrant = deps.chat.attach?.checkLocalInputGrant();
			if (preGrant !== undefined && !preGrant.ok) {
				draftSettled = true;
				draft?.cancelled();
				scope.context.notice("warn", `Input control is held elsewhere: ${preGrant.reason}`);
				deps.requestRender();
				return;
			}
			const capturedGrant = preGrant?.ok === true ? { linkId: preGrant.linkId, grantId: preGrant.grantId } : undefined;
			// submitChat can be called directly, bypassing command dispatch. Keep
			// the reserved clear command ahead of skill lookup and installation.
			const command = parseSlashCommand(text);
			if (command.kind === "skill-surface-clear") {
				dispatchSlashCommand(command, scope.context);
				return;
			}
			if (
				operatorText !== undefined &&
				(deps.arcadeEgg?.(operatorText) ||
					(await deps.chat.discoverOperatorEgg?.(operatorText, deps.openTransientAskUser ?? deps.openAskUser)))
			)
				return;
			let expanded: InteractiveSlashSubmitExpansion;
			try {
				deps.onSubmitPhase?.(submitSeq, "expansion-start");
				expanded = await deps.expandSubmit(text);
				deps.onSubmitPhase?.(submitSeq, "expansion-end");
			} catch (err) {
				if (!isAbortError(err)) throw err;
				if (captured) throw err;
				// The operator cancelled a slow attachment read. That is not a failed
				// chat: nothing is sent and the line goes back to the editor.
				draftSettled = true;
				draft?.cancelled();
				deps.requestRender();
				return;
			}
			// An MCP prompt the server refused or failed to give: the line stays for the operator to correct.
			if (expanded.promptRefusal !== undefined && expanded.template === undefined && !captured) {
				draftSettled = true;
				draft?.cancelled();
				scope.context.notice("error", expanded.promptRefusal);
				deps.requestRender();
				return;
			}
			admitDraft();
			const submitted = typedSkillLine(expanded, text);
			signal?.throwIfAborted();
			const uninstalled = submitted.pendingSkillRequests.find((request) => !request.installed);
			// A request this session refuses after the install would have changed the operator's packs for nothing.
			if (uninstalled && deps.chat.refuseSkillRequests?.(submitted.pendingSkillRequests, submitted.workingContextPaths))
				return;
			if (uninstalled && !uninstalled.marketplaceRef) {
				deps.io.stderr(`Skill "${uninstalled.name}" is not installed and no local marketplace entry is available.\n`);
				return;
			}
			if (uninstalled) {
				try {
					const res = await deps.openAskUser(
						[
							{
								question: `Skill "${uninstalled.name}" is not installed. Would you like to install it?`,
								options: [
									{ label: "Install and run", description: "Install in the active user profile and run." },
									{ label: "Install for this project and run", description: "Install in this workspace only and run." },
									{ label: "Cancel", description: "Do not install." },
								],
							},
						],
						signal ? { signal } : undefined,
					);
					signal?.throwIfAborted();
					const answer = res.answers[0]?.answer;
					if (res.cancelled || (answer !== "Install and run" && answer !== "Install for this project and run")) {
						if (captured) throw new Error("queued boot skill installation cancelled; preserving it for recovery");
						deps.io.stderr("Installation canceled.\n");
						return;
					}
					deps.io.stdout(`Installing skill "${uninstalled.name}"...\n`);
					const installed = (deps.installSkill ?? installSkill)({
						source: uninstalled.name,
						cwd: cwd(),
						scope: answer === "Install for this project and run" ? "project" : "user",
					});
					deps.io.stdout(`Installed "${uninstalled.name}".\n`);
					await deps.resources?.reload();
					signal?.throwIfAborted();
					if (installed.warnings.length > 0) {
						if (captured) throw new Error(installed.warnings.join("\n"));
						for (const warning of installed.warnings) deps.io.stderr(`${warning}\n`);
						return;
					}
					const postInstallSubmitted = typedSkillLine(await deps.expandSubmit(text), text);
					signal?.throwIfAborted();
					if (postInstallSubmitted.pendingSkillRequests.some((request) => !request.installed)) {
						throw new Error(
							`Installed pack is not available after reload; inspect it with pancode hub inspect skill:${uninstalled.name}`,
						);
					}
					await submitExpanded(postInstallSubmitted, true, captured, captured ? undefined : text, submitSeq, capturedGrant);
				} catch (err) {
					if (captured) throw err;
					if (isAbortError(err)) return;
					deps.io.stderr(
						`Failed to install skill "${uninstalled.name}": ${err instanceof Error ? err.message : String(err)}\n`,
					);
				}
				return;
			}
			await submitExpanded(submitted, true, captured, captured ? undefined : text, submitSeq, capturedGrant);
		} catch (err) {
			if (captured) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			deps.io.stderr(`[interactive] chat failed: ${msg}\n`);
			deps.requestRender();
		} finally {
			admitDraft();
		}
	};
	return { submitExpanded, recordSlashFeature, admitChat };
}
