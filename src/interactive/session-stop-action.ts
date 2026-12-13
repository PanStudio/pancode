// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared confirmation, stop invocation and plain-language outcome helper for
 * stopping a live session from any side rail (Home, Goals, Agents).
 */

import { hostname } from "node:os";
import { formatWaitClock } from "../core/format-time.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { HEARTBEAT_INTERVAL_MS } from "../lib/heartbeat/heartbeat.js";
import { type StopLiveSessionResult, stopLiveSessionOwner } from "../lib/heartbeat/session-stop.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { askOne } from "./sidebar-goals.js";

export interface ConfirmStopSessionInput {
	readonly ask: AskUserHandler;
	readonly sessionId: string;
	readonly label: string;
	readonly reason: string;
	readonly stopSession?: (sessionId: string) => Promise<StopLiveSessionResult>;
}

export type ConfirmStopSessionOutcome =
	| { readonly status: "cancelled" }
	| { readonly status: "done"; readonly ok: boolean; readonly exited: boolean; readonly text: string };

/** Plain, terminal-safe rail notice for a `stopLiveSessionOwner` outcome (no raw PIDs, signals or paths). */
function formatStopLiveSessionNotice(
	result: StopLiveSessionResult,
	label: string,
	sessionId: string,
): { readonly ok: boolean; readonly exited: boolean; readonly text: string } {
	const safeId = sanitizeCallTargetText(sessionId);
	const safeLabel = sanitizeCallTargetText(label) || safeId.slice(0, 8);
	if (!result.ok) {
		switch (result.kind) {
			case "self":
				return { ok: false, exited: false, text: "This session is open in this terminal; use /quit to stop it." };
			case "not-found":
				return { ok: false, exited: false, text: `"${safeLabel}" is no longer running.` };
			case "malformed":
				return { ok: false, exited: false, text: `Could not read the live record for "${safeLabel}".` };
			case "invalid-id":
				return { ok: false, exited: false, text: `Could not stop "${safeLabel}": invalid session id.` };
		}
	}
	if (result.exited) {
		return { ok: true, exited: true, text: `Stopped "${safeLabel}". You can resume it.` };
	}
	if (result.ownerGone === true) {
		return {
			ok: true,
			exited: false,
			text: `"${safeLabel}" is already gone; its record is released with: pancode session terminate ${safeId} --force`,
		};
	}
	if (result.host !== hostname()) {
		const host = sanitizeCallTargetText(result.host) || "another host";
		return {
			ok: true,
			exited: false,
			text: `"${safeLabel}" runs on ${host}. It was asked to stop; that computer checks for the request every ${formatWaitClock(HEARTBEAT_INTERVAL_MS)}.`,
		};
	}
	if (result.action === "signaled") {
		return { ok: true, exited: false, text: `Asked "${safeLabel}" to stop. It is still closing.` };
	}
	return {
		ok: true,
		exited: false,
		text: `Could not confirm that "${safeLabel}" stopped. Its stop request was saved.`,
	};
}

/** Ask once, stop the verified live session owner without deleting history, and return a plain rail notice. */
export async function confirmAndStopLiveSession(input: ConfirmStopSessionInput): Promise<ConfirmStopSessionOutcome> {
	const safeId = sanitizeCallTargetText(input.sessionId);
	const safeLabel = sanitizeCallTargetText(input.label) || safeId.slice(0, 8);
	const choice = await askOne(
		input.ask,
		"Stop session",
		`Stop "${safeLabel}"? It saves and closes. The conversation is kept and you can resume it.`,
		["Stop session", "Cancel"],
	);
	if (choice?.option !== "Stop session") return { status: "cancelled" };
	const stop = input.stopSession ?? ((id: string) => stopLiveSessionOwner(id, { reason: input.reason }));
	const result = await stop(input.sessionId);
	const notice = formatStopLiveSessionNotice(result, safeLabel, input.sessionId);
	return { status: "done", ...notice };
}
