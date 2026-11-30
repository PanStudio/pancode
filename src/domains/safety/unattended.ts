// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Unattended resolution of attended waits (#407, #419, #421). An operator who
 * starts a long job and walks away used to come back to a session parked on an
 * approval card or an ask_user question. After `safety.unattendedAfterMs`
 * with no keystroke, at any autonomy level, PanCode answers the wait itself and the turn continues: a
 * parked call is denied, never approved, and an unanswered question takes its
 * recommended option unless that option leaves the workspace. Every such answer is recorded so the operator can see
 * what PanCode decided while they were away.
 */

/** `decidedBy` on the `PermissionResolved` event of a card nobody answered in time. */
export const UNATTENDED_DECIDED_BY = "unattended";

/** The countdown window in milliseconds; 0 means wait for the operator forever. */
export function unattendedWindowMs(ms: number | undefined): number {
	if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return 0;
	return Math.floor(ms);
}

/** At yolo a question never waits forever: a 0 window reads as this, the shipped default (#421). */
export const YOLO_ASK_WINDOW_FLOOR_SECONDS = 300;
/** Once a window lapsed with no key pressed since, later questions wait at most this long. */
export const AWAY_ASK_WINDOW_MS = 30_000;

/**
 * How long an ask_user round waits for the operator before PanCode answers it.
 * Yolo asks like default does, but keeps the window bounded so a long run
 * never parks on a question; an operator observed away (a window lapsed and
 * no key since) gets a short window until they type again. An operator_only
 * round has no window at any autonomy level.
 */
export function askUserWindowMs(
	timeoutMs: number | undefined,
	context: { yolo: boolean; away: boolean; operatorOnly?: boolean },
): number {
	// PanCode can never answer an operator_only question, so a lapsed window only
	// ends the turn, and an author who stepped away mid-interview lost it at
	// yolo too. It waits for the operator however long they are gone, as an
	// extension interview does (F-C1).
	if (context.operatorOnly === true) return 0;
	let ms = unattendedWindowMs(timeoutMs);
	if (ms === 0 && context.yolo) ms = YOLO_ASK_WINDOW_FLOOR_SECONDS * 1000;
	return ms > 0 && context.away ? Math.min(ms, AWAY_ASK_WINDOW_MS) : ms;
}

/**
 * How long a permission card waits for the operator before PanCode denies the
 * call. Settings-change cards and any card at yolo never wait forever: a 0
 * window reads as the shipped default floor so an absent operator is always
 * auto-denied in both default and yolo. Once a window lapsed with no operator
 * presence since, later cards wait at most {@link AWAY_ASK_WINDOW_MS}.
 */
export function permissionCardWindowMs(
	timeoutMs: number | undefined,
	context: { yolo: boolean; away: boolean; settingsChange?: boolean },
): number {
	let ms = unattendedWindowMs(timeoutMs);
	if (ms === 0 && (context.yolo || context.settingsChange === true)) ms = YOLO_ASK_WINDOW_FLOOR_SECONDS * 1000;
	return ms > 0 && context.away ? Math.min(ms, AWAY_ASK_WINDOW_MS) : ms;
}

/**
 * What the model reads for a parked call the operator did not answer. It goes
 * back to the model as an ordinary denial, so the turn continues: unlike the
 * operator's Stop it ends nothing, and unlike an operator's Deny there is nobody
 * to ask what to do instead.
 */
export function unattendedPermissionReason(tool: string, seconds: number): string {
	return [
		`The operator did not answer this ${tool} approval within ${seconds} s, so PanCode denied it automatically; the call did not run.`,
		"Nobody is at the terminal to approve it: do not wait or ask again. Take another route that needs no approval, or record this open decision for your final reply and continue with the rest of the task.",
	].join("\n");
}

/** The denial account's remedy for an unattended refusal (`ToolDenial.allowedBy`). */
export const UNATTENDED_ALLOWED_BY =
	"an operator at the terminal must approve it, and nobody answered in time; continue without it and name it as an open decision in your final reply.";
