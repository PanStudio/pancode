// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Routes an agent-saved report draft into the attended in-session masked review once the active turn settles.
 * Approvals, active modals, composer typing, queued turns, unattended yolo, or session changes keep precedence and
 * fall back to a `/report send <id>` notification.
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

	const fallbackNotice = (draftId: string, reason?: string): void => {
		if (disposed) return;
		const detail = reason ? ` (${reason})` : "";
		notifications.add({
			level: "info",
			key: `report:draft:${draftId}`,
			text: `PanCode drafted a report${detail}; /report send ${draftId} reviews it`,
		});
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
		const draftSessionId = deps.session?.current()?.id ?? null;
		const generation = ++pendingGeneration;
		const attempt = (): void => {
			if (disposed || generation !== pendingGeneration) return;
			const blocked = blockReason(draftSessionId);
			if (blocked !== null) {
				if (blocked !== "session is closing") fallbackNotice(draftId, blocked);
				return;
			}
			scope.overlayLifecycle.openReportState(
				{ kind: "draft", draftId },
				{
					hostOpened: true,
					canOpen: () => blockReason(draftSessionId),
					onUnavailable: (reason) => {
						if (reason !== "session is closing") fallbackNotice(draftId, reason);
					},
				},
			);
		};
		const inFlight = deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle";
		if (!inFlight) {
			attempt();
			return;
		}
		void Promise.resolve(deps.chat.whenSettled?.()).then(attempt, () => fallbackNotice(draftId));
	});

	return () => {
		disposed = true;
		pendingGeneration += 1;
		unregister();
	};
}
