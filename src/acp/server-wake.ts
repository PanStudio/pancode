// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { ChatLoop } from "../session-control/chat-loop.js";
import { createBackgroundWorkWake, type DetachedBatchWake } from "../session-control/detached-batch-wake.js";
import type { AcpServerScope } from "./server-scope.js";

/**
 * Wakes the served session when its background work ends or waits on the main agent, with the turn shown the way mail's
 * is (`acquireMachineTurn`). Only a client that asked for `job.changed` shows turns PanCode starts; any other is sent
 * none, and its next prompt collects.
 */
export function createAcpServerWake(scope: AcpServerScope): DetachedBatchWake | null {
	const { options, handshake } = scope;
	if (options.backgroundWork === undefined) return null;
	const { chat, ...sources } = options.backgroundWork;
	const submit: ChatLoop["submit"] = async (text, turn) => {
		const sessionId = chat.getSessionId();
		if (sessionId === null) return;
		await chat.submitMachineTurn?.({
			jobId: "background-work",
			executionId: randomUUID(),
			text,
			origin: turn?.origin ?? "",
			sessionId,
			// Nothing but the person's stop ends this turn, and that goes through the chat.
			signal: new AbortController().signal,
			...(turn?.display !== undefined ? { display: turn.display } : {}),
			...(turn?.announcedWork !== undefined ? { announcedWork: turn.announcedWork } : {}),
			isAdmissionCurrent: () => turn?.isAdmissionCurrent?.() !== false,
			onStarting: () => {
				turn?.onAdmitted?.();
				return true;
			},
		});
	};
	const wake = createBackgroundWorkWake(sources, {
		chat: { ...chat, submit },
		operatorIdle: () =>
			handshake.enabledEventKinds.has("job.changed") &&
			chat.machineTurnAvailable?.() === true &&
			scope.machine.canShowTurn() &&
			scope.permission.pendingApprovals().length === 0 &&
			!options.interviews?.pendingIds?.().length &&
			!options.elicitation?.pendingIds?.().length,
	});
	const unsubscribes = [
		options.bus?.subscribe("run.completed", wake.poke),
		options.bus?.subscribe("run.failed", wake.poke),
		chat.onEvent((event) => {
			if (event.type === "agent_end" && event.retryPending === undefined) wake.poke();
		}),
	];
	return {
		poke: wake.poke,
		dispose(): void {
			for (const unsubscribe of unsubscribes) unsubscribe?.();
			wake.dispose();
		},
	};
}
