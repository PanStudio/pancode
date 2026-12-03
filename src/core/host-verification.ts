// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The feed vocabulary of host verification: dispatch publishes it while a run
 * waits for and holds the verification slot, and progress folds and the fleet
 * board read it.
 */

/** Feed event type a run's host verification publishes; see {@link VerificationSlotState}. */
export const HOST_VERIFICATION_EVENT = "host_verification";
/** The event's `message`: the run waits for the slot, then holds it and runs its checks. */
export type VerificationSlotState = "waiting for a verification slot" | "running host checks";
/** Prefix for host-verification check ids created when the operator runs a worker's refused package check (79). */
export const REFUSED_PACKAGE_CHECK_PREFIX = "package-check: ";
/** Maximum distinct `hub-confirm`-refused commands recorded per run (shared by fold, schema, and evidence packet). */
export const MAX_REFUSED_PACKAGE_CHECKS = 8;
/** Maximum length of a formatted refused command string stored on a receipt. */
export const REFUSED_PACKAGE_CHECK_MAX_COMMAND_CHARS = 256;

/** Escape Unicode control and format characters (`\p{C}`), collapse runs, and bound to 256 characters. */
function sanitizeCheckText(text: string): string {
	const cleaned = text.trim().replace(/\p{C}/gu, (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`);
	return cleaned.length <= REFUSED_PACKAGE_CHECK_MAX_COMMAND_CHARS
		? cleaned
		: `${cleaned.slice(0, REFUSED_PACKAGE_CHECK_MAX_COMMAND_CHARS - 1)}…`;
}

/** Format a command (or argv) with its worktree-relative cwd when it does not run at the worktree root. */
export function formatCheckCommand(commandOrArgv: string | ReadonlyArray<string>, relCwd?: string): string {
	const base = typeof commandOrArgv === "string" ? commandOrArgv : commandOrArgv.join(" ");
	const suffix = relCwd !== undefined && relCwd.length > 0 && relCwd !== "." ? ` (in ${relCwd})` : "";
	return sanitizeCheckText(`${base}${suffix}`);
}

export interface UnrunPackageCheckSummary {
	command: string;
	status: "run" | "skipped" | "unattended";
	reason?: string;
}

/** Return the receipt's final output text with any unrun refused package checks appended for downstream reviewers. */
export function appendUnrunPackageChecksNote(receipt: {
	output?: { state: string; text?: string };
	refusedPackageChecks?: ReadonlyArray<UnrunPackageCheckSummary>;
}): string {
	const text = receipt.output?.state === "final" ? (receipt.output.text ?? "") : "";
	const unrun = (receipt.refusedPackageChecks ?? []).filter((entry) => entry.status !== "run");
	if (unrun.length === 0) return text;
	const parts = unrun.map(
		(entry) => `${entry.command} (${entry.reason ? `${entry.status}: ${entry.reason}` : entry.status})`,
	);
	const note = `[unrun package checks: ${parts.join("; ")}]`;
	return text.length > 0 ? `${text}\n\n${note}` : note;
}
