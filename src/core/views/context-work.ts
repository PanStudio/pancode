// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ContextOperation } from "../context-operation.js";
import type { ContextActivityPayload } from "../telemetry/live-events.js";

const WIKI_RUN = "context wiki ";

export function wikiRunReason(action: string): string {
	return `${WIKI_RUN}${action}`;
}

/**
 * Whether context work runs beside the conversation. A wiki run goes on after its command has answered, so it must
 * never hold the session or a turn, and stopping it must never stop them. Every other operation belongs to the command
 * or the turn that runs it. A wiki run shares its kind with the index refresh, so its reason is what tells them apart.
 */
export function runsInBackground(operation: Pick<ContextOperation, "reason">): boolean {
	return operation.reason.startsWith(WIKI_RUN);
}

/** Whether the session's active context work refuses a message, a shell line or another context command. */
export function holdsSession(active: Pick<ContextActivityPayload, "operation"> | null | undefined): boolean {
	return !!active && !runsInBackground(active.operation);
}
