// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Routes agent-saved report draft(s) into the attended in-session masked review once the active turn settles.
 * Multiple drafts saved during one turn (or one synchronous burst) accumulate in arrival order and open in the
 * batch review overlay. Approvals, active modals, composer typing, queued turns, unattended yolo, or session
 * changes keep precedence and fall back to a `/report send` notification.
 */

import { getTerminationCoordinator } from "../core/termination.js";
import { TuiAltScreen } from "../engine/tui.js";
import { REPORT_OFFER_AWAY_MS } from "./application/overlays.js";
import type { ApplicationScope } from "./application/scope.js";

export function registerReportDraftReview(scope: ApplicationScope): (() => void) | undefined {
	const { deps, tui } = scope;
	if (!deps.registerReportReviewOpener) return undefined;
	const { notifications, editor } = scope.appPresentation;
	const { editorSubmit } = scope.appEditor;
	let disposed = false;
	let pendingGeneration = 0;
	let pendingSessionId: string | null = null;
	let pendingDraftIds: string[] = [];
	let flushScheduled = false;

	const fallbackNotice = (draftIds: ReadonlyArray<string>, reason?: string): void => {
		if (disposed || draftIds.length === 0) return;
		const detail = reason ? ` (${reason})` : "";
		if (draftIds.length === 1) {
			const draftId = draftIds[0];
			if (draftId === undefined) return;
			notifications.add({
				level: "info",
				key: `report:draft:${draftId}`,
				text: `PanCode drafted a report${detail}; /report send ${draftId} reviews it`,
			});
		} else {
			notifications.add({
				level: "info",
				key: `report:draft:batch:${draftIds[0] ?? "all"}`,
				text: `PanCode drafted ${draftIds.length} reports${detail}; /report send all reviews and sends them together`,
			});
		}
		tui.requestRender();
	};

	const blockReason = (draftSessionId: string | null): string | null => {
		if (disposed || scope.shutdownArmed !== false || getTerminationCoordinator().getPhase() !== "idle")
			return "session is closing";
		if ((deps.session?.current()?.id ?? null) !== draftSessionId) return "session changed";
		const overlayState = scope.overlayLifecycle?.getState() ?? "closed";
		if (
			overlayState === "permission-confirm" ||
			scope.overlayLifecycle?.permissionCards?.().cardOnScreen() !== null ||
			deps.toolRegistry?.hasParkedCalls() === true
		)
			return "an approval is waiting";
		if (overlayState === "ask-user" || scope.overlayLifecycle?.isAskUserWaiting?.() === true)
			return "a question is waiting";
		if (overlayState !== "closed" || scope.arcade?.isOpen() === true) return "another panel is open";
		if (tui instanceof TuiAltScreen && tui.isSearchFocused) return "search is open";
		if (editorSubmit.hasActiveEditorBash()) return "a shell command is running";
		if (editor.getText().length > 0) return "composer has draft text";
		if (deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle") return "another turn is running";
		const queue = deps.chat.queuedMessages();
		if (queue.steer.length + queue.followUp.length > 0) return "turns are queued";
		if (deps.getSettings?.().safety.autonomy === "yolo" && Date.now() - scope.lastOperatorInputAt >= REPORT_OFFER_AWAY_MS)
			return "operator is away";
		return null;
	};

	const unregister = deps.registerReportReviewOpener((draftId) => {
		if (disposed) return;
		const currentSessionId = deps.session?.current()?.id ?? null;
		if (pendingDraftIds.length > 0 && currentSessionId !== pendingSessionId) {
			pendingDraftIds = [];
			flushScheduled = false;
			pendingGeneration += 1;
		}
		if (pendingDraftIds.length === 0) pendingSessionId = currentSessionId;
		if (!pendingDraftIds.includes(draftId)) pendingDraftIds.push(draftId);
		if (flushScheduled) return;

		flushScheduled = true;
		const generation = ++pendingGeneration;
		const draftSessionId = pendingSessionId;
		const drain = (): string[] => {
			const ids = pendingDraftIds;
			pendingDraftIds = [];
			flushScheduled = false;
			return ids;
		};
		const attempt = (): void => {
			if (disposed || generation !== pendingGeneration) return;
			const ids = drain();
			if (ids.length === 0) return;
			const blocked = blockReason(draftSessionId);
			if (blocked !== null) {
				if (blocked !== "session is closing") fallbackNotice(ids, blocked);
				return;
			}
			const first = ids[0];
			if (first === undefined) return;
			const request =
				ids.length === 1 ? ({ kind: "draft", draftId: first } as const) : ({ kind: "batch", draftIds: ids } as const);
			scope.overlayLifecycle.openReportState(request, {
				hostOpened: true,
				canOpen: () => blockReason(draftSessionId),
				onUnavailable: (reason) => {
					if (reason !== "session is closing") fallbackNotice(ids, reason);
				},
			});
		};
		const inFlight = deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle";
		if (!inFlight) {
			queueMicrotask(attempt);
			return;
		}
		void Promise.resolve(deps.chat.whenSettled?.()).then(attempt, () => {
			if (disposed || generation !== pendingGeneration) return;
			fallbackNotice(drain());
		});
	});

	return () => {
		disposed = true;
		pendingGeneration += 1;
		pendingDraftIds = [];
		flushScheduled = false;
		unregister();
	};
}
