// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ChatLoop } from "../session-control/chat-loop.js";

type SessionSwitchChat = Pick<ChatLoop, "cancel" | "turnPhase" | "whenSettled">;

/** Resolves when the turn next comes to rest. A caller loops on the phase, since another turn may start at once. */
export const nextIdleTurn = (chat: Pick<ChatLoop, "onTurnPhase">): Promise<void> =>
	new Promise((resolve) => {
		const stop = chat.onTurnPhase((phase) => {
			if (phase.kind !== "idle") return;
			stop();
			resolve();
		});
	});

/** Settle an active turn before its owning session writer can be replaced, and say what the wait is for. */
export function settleChatBeforeSessionSwitch(
	chat: SessionSwitchChat,
	notify: (level: "info", text: string, key: string) => void,
	command: "fork" | "new" | "resume" | "tree",
): Promise<void> | null {
	if (chat.turnPhase().kind === "idle") return null;
	notify("info", `/${command}: canceling the active run first`, `session:${command}`);
	chat.cancel();
	return chat.whenSettled();
}
