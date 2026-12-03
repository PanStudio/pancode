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
export const REFUSED_PACKAGE_CHECK_PREFIX = "package-check-";
/** Maximum distinct `hub-confirm`-refused commands recorded per run (shared by fold, schema, and evidence packet). */
export const MAX_REFUSED_PACKAGE_CHECKS = 8;
/** Maximum length of a formatted refused command string stored on a receipt. */
export const REFUSED_PACKAGE_CHECK_MAX_COMMAND_CHARS = 256;

export interface RunRefusedPackageCheck {
	command: string;
	status: "run" | "skipped" | "unattended";
	reason?: string;
	overflowCount?: number;
}

function escapeCheckText(text: string): string {
	return text.trim().replace(/\p{C}/gu, (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`);
}

function clipText(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** Format a command (or argv) with its worktree-relative cwd, cutting the command before appending the cwd suffix (79). */
export function formatCheckCommand(commandOrArgv: string | ReadonlyArray<string>, relCwd?: string): string {
	const rawBase = escapeCheckText(typeof commandOrArgv === "string" ? commandOrArgv : commandOrArgv.join(" "));
	const suffix =
		relCwd !== undefined && relCwd.length > 0 && relCwd !== "." ? ` (in ${clipText(escapeCheckText(relCwd), 64)})` : "";
	return `${clipText(rawBase, REFUSED_PACKAGE_CHECK_MAX_COMMAND_CHARS - suffix.length)}${suffix}`;
}

export function unrunPackageChecksOf(
	checks: ReadonlyArray<RunRefusedPackageCheck> | undefined,
): RunRefusedPackageCheck[] {
	return (checks ?? []).filter((entry) => entry.status !== "run");
}

export function unrunPackageCheckCommands(checks: ReadonlyArray<RunRefusedPackageCheck> | undefined): string[] {
	return unrunPackageChecksOf(checks).map((entry) => entry.command);
}

/** Total unrun refused commands represented by `checks`, expanding any cap-exceeded summary entry via `overflowCount`. */
export function unrunPackageCheckCount(checks: ReadonlyArray<RunRefusedPackageCheck> | undefined): number {
	return unrunPackageChecksOf(checks).reduce((sum, entry) => sum + (entry.overflowCount ?? 1), 0);
}

export function formatUnrunPackageCheckEntry(entry: RunRefusedPackageCheck): string {
	return `${entry.command} (${entry.reason ? `${entry.status}: ${entry.reason}` : entry.status})`;
}

/** Return the receipt's final output text with any unrun refused package checks appended for downstream reviewers. */
export function appendUnrunPackageChecksNote(receipt: {
	output?: { state: string; text?: string };
	refusedPackageChecks?: ReadonlyArray<RunRefusedPackageCheck>;
}): string {
	const text = receipt.output?.state === "final" ? (receipt.output.text ?? "") : "";
	const unrun = unrunPackageChecksOf(receipt.refusedPackageChecks);
	if (unrun.length === 0) return text;
	const note = `[unrun package checks: ${unrun.map(formatUnrunPackageCheckEntry).join("; ")}]`;
	return text.length > 0 ? `${text}\n\n${note}` : note;
}
