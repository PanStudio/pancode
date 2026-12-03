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

/** Format an argv vector for operator display, escaping all Unicode control and format characters (`\p{C}`). */
export function formatCheckArgv(argv: ReadonlyArray<string>): string {
	return argv.map((part) => part.replace(/\p{C}/gu, (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`)).join(" ");
}

/** Append an unrun-package-check notice to a predecessor handoff so downstream reviewers know which checks did not run. */
export function appendUnrunPackageChecksNote(
	text: string,
	checks: ReadonlyArray<{ command: string; status: "run" | "skipped" | "unattended" }> | undefined,
): string {
	const unrun = (checks ?? []).filter((entry) => entry.status !== "run");
	if (unrun.length === 0) return text;
	const note = `[unrun package checks: ${unrun.map((entry) => `${entry.command} (${entry.status})`).join("; ")}]`;
	return text.length > 0 ? `${text}\n\n${note}` : note;
}
