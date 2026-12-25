// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ChatLoop } from "../session-control/chat-loop.js";

type SessionSwitchChat = Pick<ChatLoop, "cancel" | "turnPhase" | "whenSettled">;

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
