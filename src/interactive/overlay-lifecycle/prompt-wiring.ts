// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { askUserWindowMs, unattendedWindowMs } from "../../domains/safety/unattended.js";
import type { ApplicationInputTui } from "../../engine/tui.js";
import { sessionApprovalTask } from "../../session-control/approval-request-facts.js";
import type { ToolApprovalStateEvent } from "../../session-control/chat-loop.js";
import { unattendedTimeoutNotice } from "../../tools/ask-user.js";
import { appendInterviewRecord, appendNotice } from "../command-output.js";
import type { InteractiveDeps } from "../interactive-deps.js";
import type { InteractiveTickers } from "../interactive-tickers.js";
import { motionClockFor } from "../motion.js";
import type { OverlayAskUserLifecycle, OverlayAskUserLifecycleDeps } from "../overlay-ask-user-lifecycle.js";
import { createOverlayAskUserLifecycle } from "../overlay-ask-user-lifecycle.js";
import type { showPancodeOverlayFrame } from "../overlay-frame.js";
import type { OverlayPermissionLifecycle } from "../overlay-permission-lifecycle.js";
import { createOverlayPermissionLifecycle } from "../overlay-permission-lifecycle.js";
import type { OverlayTransitions } from "../overlay-transitions.js";
import { type CardDesk, draftKeyRow } from "../permission-card-rows.js";
import { type PermissionInspectionHint, permissionOverlayHint } from "../permission-hint.js";
import type { PermissionOverlayBodyHandle } from "../permission-overlay.js";
import { createPermissionOverlayBody } from "../permission-overlay.js";
import { bindDockedWorkerApproval } from "../worker-activity.js";

export interface WirePermissionOverlayContext {
	app: Pick<InteractiveDeps, "bus" | "chat" | "dispatch" | "getSettings" | "session" | "toolRegistry">;
	tui: ApplicationInputTui;
	busNoticeSink: Parameters<typeof appendNotice>[2];
	chatRenderer: { applyEvent(event: ToolApprovalStateEvent): void };
	showOverlayFrame: typeof showPancodeOverlayFrame;
	overlayTransitions: OverlayTransitions;
	closeOverlay: () => void;
	setPermissionBody: (body: PermissionOverlayBodyHandle | null) => void;
	onPermissionSettleOpen: () => void;
	isPermissionSettling: () => boolean;
	inspectionHint: () => PermissionInspectionHint;
	/** The draft under the card, while it has the keyboard. */
	draftUnderCard: () => CardDesk["draft"];
	onToolResumed?: (toolCallId: string) => void;
	onToolJudging?: (toolCallId: string) => void;
	onOperatorParked?: () => void;
	observeCommand?: (command: string) => void;
}

export function wirePermissionOverlay(ctx: WirePermissionOverlayContext): OverlayPermissionLifecycle {
	const {
		app,
		tui,
		busNoticeSink,
		chatRenderer,
		showOverlayFrame,
		overlayTransitions,
		closeOverlay,
		setPermissionBody,
		onPermissionSettleOpen,
		isPermissionSettling,
		inspectionHint,
		draftUnderCard,
	} = ctx;

	const overlayPermission = createOverlayPermissionLifecycle({
		...(app.toolRegistry ? { toolRegistry: app.toolRegistry } : {}),
		bus: app.bus,
		dispatch: app.dispatch,
		getAutonomy: () => app.getSettings?.().safety.autonomy ?? "default",
		getApprovalTask: (turnId) => sessionApprovalTask(app.session, turnId),
		getOverlayState: () => overlayTransitions.state,
		openPermissionOverlay: (view, inspect, invocation, advisory, countdown, workerWindow, window) => {
			if (overlayTransitions.state === "permission-confirm") return false;
			const body = createPermissionOverlayBody(
				view,
				inspect,
				invocation,
				advisory,
				countdown,
				() => app.chat.isStreaming(),
				workerWindow,
				isPermissionSettling,
				window,
				() => ({ waiting: overlayPermission.waiting(), draft: draftUnderCard() }),
			);
			setPermissionBody(body);
			const copyable = body.copyableCommand();
			if (copyable !== null) ctx.observeCommand?.(copyable);
			onPermissionSettleOpen();
			const handle = showOverlayFrame(tui, body, {
				keepComposer: true,
				card: true,
				markerId: "permission-confirm",
				awaitingInput: true,
				asks: () => body.ask(),
				clock: () => body.clock(),
				title: "Permission",
				footerHint: (innerWidth) => {
					const draft = draftUnderCard();
					if (draft !== null) return body.isShowingChoices() ? "" : draftKeyRow(draft, innerWidth - 4);
					if (body.isReviewing()) return "";
					return permissionOverlayHint(innerWidth, {
						inspection: inspectionHint(),
						terms: body.isShowingTerms() ? "open" : "closed",
						scrollable: body.isCardScrollable(),
						choicesShown: body.isShowingChoices(),
						stops: view.origin.kind !== "worker" || app.chat.isStreaming(),
						commandUnread: body.choicesOutOfView(),
						copyable: body.canCopyCommand(),
						reviewed: body.reviewsStandingGrant(),
					});
				},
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
		motion: motionClockFor(tui),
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
		canLocalDecide: () => {
			const attach = app.chat.attach;
			if (attach === undefined) return { ok: true };
			const localGrant = attach.checkLocalInputGrant();
			if (!localGrant.ok) return { ok: false, reason: localGrant.reason };
			const auth = attach.authorizeApproval({ linkId: localGrant.linkId, grantId: localGrant.grantId });
			return auth.ok ? { ok: true } : { ok: false, reason: auth.reason };
		},
	});
	// A worker row names `[Enter] on the card` only for the run whose approval card is docked here.
	bindDockedWorkerApproval(() => {
		const origin = overlayPermission.cardOnScreen()?.origin;
		return origin?.kind === "worker" ? origin.runId : null;
	});
	return overlayPermission;
}

export interface WireAskUserOverlayContext {
	tui: ApplicationInputTui;
	busNoticeSink: Parameters<typeof appendNotice>[2];
	interactiveTickers: Pick<InteractiveTickers, "renderContextIsland" | "renderTaskIsland">;
	overlayTransitions: OverlayTransitions;
	getSettings?: InteractiveDeps["getSettings"];
	registerAskUserHandler?: InteractiveDeps["registerAskUserHandler"];
	lastOperatorInputAt?: () => number;
	onOperatorParked?: () => void;
	onAskUserRoundOpened?: OverlayAskUserLifecycleDeps["onRoundOpened"];
	onAskUserRoundClosed?: OverlayAskUserLifecycleDeps["onRoundClosed"];
	openAskUserOverlay?: OverlayAskUserLifecycleDeps["openAskUserOverlay"];
	canLocalAnswer?: OverlayAskUserLifecycleDeps["canLocalAnswer"];
	canReclaimOnLoss?: OverlayAskUserLifecycleDeps["canReclaimOnLoss"];
	reclaimLocalControl?: OverlayAskUserLifecycleDeps["reclaimLocalControl"];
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
		closeOverlay: () => overlayTransitions.close(),
		replaceInterruptedOverlay: (from, to) =>
			overlayTransitions.replace?.(from, to === null ? null : { state: "ask-user", handle: to }),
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
		...(ctx.canLocalAnswer ? { canLocalAnswer: ctx.canLocalAnswer } : {}),
		...(ctx.canReclaimOnLoss ? { canReclaimOnLoss: ctx.canReclaimOnLoss } : {}),
		...(ctx.reclaimLocalControl ? { reclaimLocalControl: ctx.reclaimLocalControl } : {}),
		onLocalReclaimed: (message) => {
			appendNotice("info", message, busNoticeSink);
		},
		onLocalBlocked: (reason) => {
			appendNotice("warn", `Input control is held elsewhere: ${reason}`, busNoticeSink);
		},
		...(ctx.onOperatorParked ? { onOperatorParked: ctx.onOperatorParked } : {}),
		...(ctx.onAskUserRoundOpened ? { onRoundOpened: ctx.onAskUserRoundOpened } : {}),
		...(ctx.onAskUserRoundClosed ? { onRoundClosed: ctx.onAskUserRoundClosed } : {}),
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
		onRoundTimedOut: (questions, result, exposure) => {
			awaySince = Date.now();
			appendNotice("warn", unattendedTimeoutNotice(questions, result, exposure), busNoticeSink);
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
