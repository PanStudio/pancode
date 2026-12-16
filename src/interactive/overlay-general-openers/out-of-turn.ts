// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { holdCutOffText } from "../../lib/secrets/redaction.js";
import { outOfTurnRouteLabel } from "../../session-control/side-question.js";
import { openDraftOverlay, type TakenDraft } from "../overlays/draft.js";
import { openPromptPreviewOverlay } from "../overlays/prompt-preview.js";
import { openPromptTemplateOverlay } from "../overlays/prompt-template.js";
import { openSideQuestionOverlay } from "../overlays/side-question.js";
import type { OverlayGeneralOpeners, OverlayGeneralOpenersDeps } from "./types.js";

export function createOutOfTurnOpeners(
	deps: Pick<
		OverlayGeneralOpenersDeps,
		| "openSideQuestionOverlay"
		| "openDraftOverlay"
		| "openPromptPreviewOverlay"
		| "openPromptTemplateOverlay"
		| "transitions"
		| "askSideQuestion"
		| "draftCandidates"
		| "notify"
		| "tui"
		| "isTurnInFlight"
		| "telemetry"
		| "composer"
		| "closeOverlay"
		| "requestRender"
	>,
): Pick<OverlayGeneralOpeners, "openSideQuestion" | "openDraft" | "openPromptPreview" | "openPromptTemplate"> {
	const openSideQuestionOverlayFactory = deps.openSideQuestionOverlay ?? openSideQuestionOverlay;

	/**
	 * `/btw <question>`: one model round beside the session, rendered in an
	 * overlay and nowhere else. Esc aborts a round that is still streaming and
	 * closes one that has settled; both paths run through the same abort
	 * controller, so a cancelled round never keeps a stream alive behind a closed
	 * overlay.
	 */
	const openSideQuestion = (question: string): void => {
		if (deps.transitions.state !== "closed") return;
		const ask = deps.askSideQuestion;
		if (!ask) {
			deps.notify("error", "/btw is not wired in this session", "btw:unavailable");
			return;
		}
		const controller = new AbortController();
		deps.transitions.state = "side-question";
		const session = openSideQuestionOverlayFactory(deps.tui, {
			question,
			onClose: () => controller.abort(),
			// Live as the rail reads it: a streaming turn, or a worker the board has not settled.
			isRunLive: () =>
				deps.isTurnInFlight?.() === true ||
				deps.telemetry.snapshot().runs.some((run) => !["completed", "failed", "aborted", "dead"].includes(run.status)),
		});
		deps.transitions.handle = session;
		deps.requestRender();
		void ask(question, {
			signal: controller.signal,
			onDelta: (partialText) => session.setAnswer(partialText),
			onRoute: (route) => session.setRoute?.(outOfTurnRouteLabel(route)),
		})
			.then((outcome) => {
				if (outcome.status === "answered") {
					if (outcome.route !== undefined) session.setRoute?.(outOfTurnRouteLabel(outcome.route));
					session.settle({ kind: "answered", text: outcome.text });
					return;
				}
				if (outcome.status === "aborted") {
					session.settle({ kind: "aborted", text: outcome.text });
					return;
				}
				// A refusal or a failed round is a question nobody answered; say so, or the
				// bare reason reads like a status line (#415).
				session.settle({ kind: "error", reason: `Not answered: ${outcome.reason.replace(/\.?$/u, ".")}` });
			})
			.catch((error: unknown) => {
				session.settle({ kind: "error", reason: error instanceof Error ? error.message : String(error) });
			});
	};

	/**
	 * `/draft [N] <request>`: N candidate rounds in parallel.
	 */
	const openDraft = (request: string, count: number): void => {
		if (deps.transitions.state !== "closed") return;
		const run = deps.draftCandidates;
		if (!run) {
			deps.notify("error", "/draft is not wired in this session", "draft:unavailable");
			return;
		}
		const composer = deps.composer;
		const controller = new AbortController();
		deps.transitions.state = "draft";
		const session = (deps.openDraftOverlay ?? openDraftOverlay)(deps.tui, {
			request,
			count,
			rows: process.stdout.rows ?? 40,
			onEscape: () => deps.closeOverlay(),
			...(composer
				? {
						onUse: (taken: TakenDraft) => {
							// Appended, never replaced: the composer has no confirm-before-replace
							// path, and a typed message must survive taking a draft.
							const held = composer.getText().trimEnd();
							composer.setText(held.length > 0 ? `${held}\n\n${taken.text}` : taken.text);
							deps.closeOverlay();
						},
					}
				: {}),
			onClose: () => controller.abort(),
		});
		deps.transitions.handle = session;
		deps.requestRender();
		void (async () => {
			const outcome = await run(request, count, {
				signal: controller.signal,
				onCandidate: (index, partialText) => session.setCandidate(index, { kind: "streaming", text: partialText }),
				onRoute: (route) => session.setRoute?.(outOfTurnRouteLabel(route)),
			});
			if (outcome.status === "refused") {
				session.refuse(outcome.reason);
				return;
			}
			outcome.candidates.forEach((candidate, index) => {
				const route = candidate.route === undefined ? {} : { route: outOfTurnRouteLabel(candidate.route) };
				session.setCandidate(
					index,
					candidate.status === "drafted"
						? // An abort leaves whatever a candidate had, which no later text can resolve (#446).
							{ kind: "drafted", text: outcome.aborted ? holdCutOffText(candidate.text) : candidate.text, ...route }
						: { kind: "failed", reason: candidate.reason, ...route },
				);
			});
		})().catch((error: unknown) => {
			session.refuse(error instanceof Error ? error.message : String(error));
		});
	};

	/**
	 * `/preview [text]`: read-only Markdown preview of the expanded composer draft
	 * (or explicit text). Never mutates the composer, preserving `#55` suggestions.
	 */
	const openPromptPreview = (text?: string): void => {
		if (deps.transitions.state !== "closed") return;
		const sourceText = text ?? deps.composer?.getExpandedText?.() ?? deps.composer?.getText() ?? "";
		deps.transitions.state = "prompt-preview";
		deps.transitions.handle = (deps.openPromptPreviewOverlay ?? openPromptPreviewOverlay)(deps.tui, {
			text: sourceText,
			rows: process.stdout.rows ?? 40,
			onClose: () => deps.closeOverlay(),
		});
		deps.requestRender();
	};

	/**
	 * `/template [preset]`: section-by-section prompt builder. Appends to any
	 * existing composer draft via `appendLiteralText` (falling back to expanded
	 * `setLiteralText`) so `[paste #N]` blocks and `pastedBangOffsets` stay
	 * intact and any leading `!` stays literal; never auto-submits.
	 */
	const openPromptTemplate = (preset?: string): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "prompt-template";
		deps.transitions.handle = (deps.openPromptTemplateOverlay ?? openPromptTemplateOverlay)(deps.tui, {
			...(preset !== undefined ? { preset } : {}),
			rows: process.stdout.rows ?? 40,
			onCancel: () => deps.closeOverlay(),
			onInsert: (formatted) => {
				const composer = deps.composer;
				if (composer) {
					if (composer.appendLiteralText) {
						composer.appendLiteralText(formatted);
					} else {
						const held = (composer.getExpandedText?.() ?? composer.getText()).trimEnd();
						const combined = held.length > 0 ? `${held}\n\n${formatted}` : formatted;
						if (composer.setLiteralText) composer.setLiteralText(combined);
						else composer.setText(combined);
					}
				}
				deps.closeOverlay();
			},
		});
		deps.requestRender();
	};

	return { openSideQuestion, openDraft, openPromptPreview, openPromptTemplate };
}
