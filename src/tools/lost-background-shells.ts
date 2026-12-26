// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { asRecord } from "../core/type-guards.js";
import type { SessionEntry } from "../domains/session/index.js";
import type { BackgroundWork } from "./background-work.js";

/**
 * Put back the background commands a conversation started and never got a result of: it closed, and they ended with it.
 * The model was told PanCode would name each when it ends, so each comes back as one that has, and the next turn
 * collects it as any other. The collected text in the transcript is what keeps a later resume from telling it again.
 */
export function restoreLostBackgroundShells(
	work: Pick<BackgroundWork, "restoreLost">,
	sessionId: string,
	entries: ReadonlyArray<SessionEntry>,
): void {
	const commands = new Map<unknown, string>();
	const open = new Map<string, string>();
	for (const entry of entries) {
		if (open.size > 0) {
			const text = JSON.stringify(entry);
			for (const id of open.keys()) if (new RegExp(`${id} finished: [^("]*\\(bash `, "u").test(text)) open.delete(id);
		}
		if (entry.kind !== "message") continue;
		const payload = asRecord(entry.payload);
		if (entry.role === "tool_call") {
			const command = asRecord(payload?.args)?.command;
			if (typeof command === "string") commands.set(payload?.toolCallId, command);
		} else if (entry.role === "tool_result") {
			const details = asRecord(asRecord(payload?.result)?.details);
			const command = commands.get(payload?.toolCallId);
			if (details?.outcome === "backgrounded" && typeof details.backgroundId === "string" && command !== undefined)
				open.set(details.backgroundId, command);
		}
	}
	for (const [id, command] of open) work.restoreLost({ id, sessionId, command });
}
