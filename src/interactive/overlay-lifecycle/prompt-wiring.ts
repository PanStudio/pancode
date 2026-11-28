// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { askUserWindowMs, unattendedWindowMs } from "../../domains/safety/unattended.js";
import type { TUI } from "../../engine/tui.js";
import { sessionApprovalTask } from "../../session-control/approval-request-facts.js";
import type { ToolApprovalStateEvent } from "../../session-control/chat-loop.js";
import { appendInterviewRecord, appendNotice } from "../command-output.js";
import type { InteractiveDeps } from "../interactive-deps.js";
import type { InteractiveTickers } from "../interactive-tickers.js";
import type { OverlayAskUserLifecycle, OverlayAskUserLifecycleDeps } from "../overlay-ask-user-lifecycle.js";
import { createOverlayAskUserLifecycle } from "../overlay-ask-user-lifecycle.js";
import type { showPancodeOverlayFrame } from "../overlay-frame.js";
import type { OverlayPermissionLifecycle } from "../overlay-permission-lifecycle.js";
import { createOverlayPermissionLifecycle } from "../overlay-permission-lifecycle.js";
import type { OverlayTransitions } from "../overlay-transitions.js";
import type { PermissionInspectionHint } from "../permission-hint.js";
import type { PermissionOverlayBodyHandle } from "../permission-overlay.js";
import { createPermissionOverlayBody } from "../permission-overlay.js";
import { permissionOverlayHint, permissionOverlayTone, permissionRailTitle } from "../permission-overlay-model.js";
import { bindDockedWorkerApproval } from "../worker-activity.js";

export interface WirePermissionOverlayContext {
	app: Pick<InteractiveDeps, "bus" | "chat" | "dispatch" | "getSettings" | "session" | "toolRegistry">;
	tui: TUI;
	editor: { getText(): string };
	busNoticeSink: Parameters<typeof appendNotice>[2];
	chatRenderer: { applyEvent(event: ToolApprovalStateEvent): void };
	showOverlayFrame: typeof showPancodeOverlayFrame;
	overlayTransitions: OverlayTransitions;
	closeOverlay: () => void;
	setPermissionBody: (body: PermissionOverlayBodyHandle | null) => void;
	onPermissionSettleOpen: () => void;
	isPermissionSettling: () => boolean;
	inspectionHint: () => PermissionInspectionHint;
	onToolResumed?: (toolCallId: string) => void;
	onToolJudging?: (toolCallId: string) => void;
	onOperatorParked?: () => void;
}

export function wirePermissionOverlay(ctx: WirePermissionOverlayContext): OverlayPermissionLifecycle {
	const {
		app,
		tui,
		editor,
		busNoticeSink,
		chatRenderer,
		showOverlayFrame,
		overlayTransitions,
		closeOverlay,
		setPermissionBody,
		onPermissionSettleOpen,
		isPermissionSettling,
		inspectionHint,
	} = ctx;

	const overlayPermission = createOverlayPermissionLifecycle({
		...(app.toolRegistry ? { toolRegistry: app.toolRegistry } : {}),
		bus: app.bus,
		dispatch: app.dispatch,
		getAutonomy: () => app.getSettings?.().safety.autonomy ?? "default",
		getApprovalTask: (turnId) => sessionApprovalTask(app.session, turnId),
		getOverlayState: () => overlayTransitions.state,
		openPermissionOverlay: (view, inspect, invocation, advisory, countdown, workerWindow) => {
			if (overlayTransitions.state === "permission-confirm") return false;
			// The draft reader lets the card say that Enter is inert while a draft
			// exists (#186), beside the rail that names the key that clears it.
			const body = createPermissionOverlayBody(
				view,
				inspect,
				invocation,
				advisory,
				countdown,
				() => editor.getText().length > 0,
				() => app.chat.isStreaming(),
				workerWindow,
				isPermissionSettling,
			);
			setPermissionBody(body);
			onPermissionSettleOpen();
			const handle = showOverlayFrame(tui, body, {
				// The card takes the editor's rails and keeps the draft editable under
				// it: a steer typed while the call is parked is what the CONFIRM rail
				// is for.
				keepComposer: true,
				approval: true,
				// Not derived from the title: that one is classified per decision
				// axis and is one of five strings for the same modal.
				markerId: "permission-confirm",
				awaitingInput: true,
				// Read per frame: a call that parks behind this one moves the count.
				title: (context) =>
					permissionRailTitle(view, {
						actor: context?.actor ?? "",
						room: context?.room ?? Number.POSITIVE_INFINITY,
						// Every ask this card holds back, the worker asks behind it included:
						// their windows run whether or not anything on screen counts them.
						queueDepth:
							(app.toolRegistry?.parkedCount() ?? 0) +
							overlayPermission.queuedWorkerAsks() +
							(view.origin.kind === "worker" ? 1 : 0),
					}),
				tone: permissionOverlayTone(view),
				// Read per frame: the footer names what Enter does right now, and
				// that depends on whether the composer holds a draft and on whether
				// the mutation is open.
				footerHint: (innerWidth) =>
					permissionOverlayHint(
						innerWidth,
						editor.getText().length > 0,
						inspectionHint(),
						body.isShowingTerms() ? "open" : "closed",
						body.isCardScrollable(),
						body.isShowingChoices(),
						view.origin.kind === "worker" && !app.chat.isStreaming() ? "stop" : undefined,
						body.isShowingReadingKeys(),
					),
			});
			if (!overlayTransitions.showPermission(handle)) {
				handle.hide();
				setPermissionBody(null);
				return false;
			}
			tui.requestRender();
			return true;
		},
		closeOverlay,
		appendNotice: (level, text, source) => appendNotice(level, text, busNoticeSink, source),
		applyApprovalState: (event) => {
			chatRenderer.applyEvent(event);
			if (event.state === "resumed") ctx.onToolResumed?.(event.toolCallId);
			if (event.state === "judging") ctx.onToolJudging?.(event.toolCallId);
		},
		requestRender: () => tui.requestRender(),
		// An operator cancel, audited as one. The reason distinguishes it from an
		// Esc or Ctrl-C in the audit trail without inventing a new abort source.
		stopActiveTurn: (reason) =>
			app.chat.cancel({
				reason,
				source: "stream_cancel",
				auditReason: "operator stopped the turn at a permission prompt",
			}),
		...(ctx.onOperatorParked ? { onOperatorParked: ctx.onOperatorParked } : {}),
		getUnattendedWindowMs: () => unattendedWindowMs(app.getSettings?.().safety.unattendedAfterMs),
	});
	// A worker row names `[Enter] on the card` only for the run whose approval card is docked here.
	bindDockedWorkerApproval(() => {
		const origin = overlayPermission.cardOnScreen()?.origin;
		return origin?.kind === "worker" ? origin.runId : null;
	});
	return overlayPermission;
}

export interface WireAskUserOverlayContext {
	tui: TUI;
	busNoticeSink: Parameters<typeof appendNotice>[2];
	interactiveTickers: Pick<InteractiveTickers, "renderContextIsland" | "renderTaskIsland">;
	overlayTransitions: OverlayTransitions;
	getSettings?: InteractiveDeps["getSettings"];
	registerAskUserHandler?: InteractiveDeps["registerAskUserHandler"];
	lastOperatorInputAt?: () => number;
	onOperatorParked?: () => void;
	openAskUserOverlay?: OverlayAskUserLifecycleDeps["openAskUserOverlay"];
}

export function wireAskUserOverlay(ctx: WireAskUserOverlayContext): OverlayAskUserLifecycle {
	const { tui, busNoticeSink, interactiveTickers, overlayTransitions } = ctx;
	// When a question window last lapsed with nobody at the keyboard; a keystroke after it ends the latch.
	let awaySince: number | null = null;
	return createOverlayAskUserLifecycle({
		tui,
		getOverlayState: () => overlayTransitions.state,
		setOverlayState: (state) => {
			overlayTransitions.state = state;
		},
		getOverlayHandle: () => overlayTransitions.handle,
		setOverlayHandle: (handle) => {
			overlayTransitions.handle = handle;
		},
		replaceInterruptedOverlay: (from, to) => overlayTransitions.replaceInterrupted?.(from, to),
		onHarnessWaiting: () => {
			appendNotice(
				"info",
				"PanCode has a question for you, hidden behind this overlay. Close it to answer.",
				busNoticeSink,
			);
			ctx.onOperatorParked?.();
		},
		renderContextIsland: () => interactiveTickers.renderContextIsland(),
		renderTaskIsland: () => interactiveTickers.renderTaskIsland(),
		requestRender: () => tui.requestRender(),
		...(ctx.registerAskUserHandler ? { registerHandler: ctx.registerAskUserHandler } : {}),
		...(ctx.openAskUserOverlay ? { openAskUserOverlay: ctx.openAskUserOverlay } : {}),
		...(ctx.onOperatorParked ? { onOperatorParked: ctx.onOperatorParked } : {}),
		getUnattendedWindowMs: (questions) => {
			const safety = ctx.getSettings?.().safety;
			const lastInput = ctx.lastOperatorInputAt?.();
			const away = awaySince !== null && (lastInput === undefined || lastInput < awaySince);
			return askUserWindowMs(safety?.unattendedAfterMs, {
				yolo: safety?.autonomy === "yolo",
				away,
				operatorOnly: questions.some((question) => question.operator_only === true),
			});
		},
		onRoundTimedOut: (questions, result) => {
			awaySince = Date.now();
			const open = Math.max(0, questions.length - result.answers.length);
			const seconds = result.timedOut?.afterSeconds ?? 0;
			if (questions.some((question) => question.operator_only === true)) {
				appendNotice(
					"warn",
					`No answer within ${seconds}s. This was your own choice to make, so PanCode chose nothing, recorded nothing, and ended the turn; the choice stays open.`,
					busNoticeSink,
				);
				return;
			}
			appendNotice(
				"warn",
				// The question row above already lists each pick marked `chosen by PanCode`; this says why and what happens now.
				`No answer within ${seconds}s, so PanCode chose for you on ${open === 1 ? "the open question" : `${open} open questions`}, taking the recommended option where one was offered unless it left the workspace, and continued. The question row above shows each pick; tell Panos if one is wrong.`,
				busNoticeSink,
			);
		},
		onRoundAnswered: (questions, answers) =>
			appendInterviewRecord(
				answers.map((answer) => ({
					label:
						questions.find((question) => question.question === answer.question)?.header ??
						answer.question.split("\n").find((line) => line.trim().length > 0) ??
						answer.question,
					answer: answer.answer,
				})),
				busNoticeSink,
			),
	});
}
