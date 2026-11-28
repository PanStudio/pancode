// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { holdCutOffText } from "../../lib/secrets/redaction.js";
import { outOfTurnRouteLabel } from "../../session-control/side-question.js";
import { openDraftOverlay, type TakenDraft } from "../overlays/draft.js";
import { openSideQuestionOverlay } from "../overlays/side-question.js";
import type { OverlayGeneralOpeners, OverlayGeneralOpenersDeps } from "./types.js";

export function createOutOfTurnOpeners(
	deps: Pick<
		OverlayGeneralOpenersDeps,
		| "openSideQuestionOverlay"
		| "openDraftOverlay"
		| "transitions"
		| "askSideQuestion"
		| "draftCandidates"
		| "notify"
		| "tui"
		| "terminal"
		| "isTurnInFlight"
		| "telemetry"
		| "composer"
		| "closeOverlay"
		| "requestRender"
	>,
): Pick<OverlayGeneralOpeners, "openSideQuestion" | "openDraft"> {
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
			columns: deps.terminal.columns,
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
			columns: deps.terminal.columns,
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

	return { openSideQuestion, openDraft };
}
