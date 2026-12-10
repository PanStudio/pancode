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
): Array<RunRefusedPackageCheck & { status: "skipped" | "unattended" }> {
	return (checks ?? []).filter(
		(entry): entry is RunRefusedPackageCheck & { status: "skipped" | "unattended" } => entry.status !== "run",
	);
}

/** Total unrun refused commands represented by `checks`, expanding any cap-exceeded summary entry via `overflowCount`. */
export function unrunPackageCheckCount(checks: ReadonlyArray<RunRefusedPackageCheck> | undefined): number {
	return unrunPackageChecksOf(checks).reduce((sum, entry) => sum + (entry.overflowCount ?? 1), 0);
}

export function formatUnrunPackageCheckEntry(entry: RunRefusedPackageCheck): string {
	return `${entry.command} (${entry.reason ? `${entry.status}: ${entry.reason}` : entry.status})`;
}

const MAX_HOST_HANDOFF_PATHS = 32;
const MAX_HOST_HANDOFF_CHECKS = 16;

interface HostHandoffReceipt {
	output?: { state: string; text?: string; truncated?: boolean };
	refusedPackageChecks?: ReadonlyArray<RunRefusedPackageCheck>;
	quality?: {
		resultContract?: { sourceId: string; conformance: string } | null;
		typedValidations?: ReadonlyArray<{ sourceId: string; validatorDigest: string; passed: boolean }>;
	};
	worktree?: { changedPaths?: ReadonlyArray<string>; snapshot?: string };
	checkoutChanges?: { changedPaths: ReadonlyArray<string>; attribution: string };
	hostVerification?: {
		status: string;
		checks: ReadonlyArray<{
			check: string;
			exitCode: number;
			memo?: boolean;
			notRun?: string;
			baseComparison?: { status: string; exitCode?: number; reason?: string };
		}>;
	};
}

function formatBoundedList(entries: ReadonlyArray<string>, limit: number): string {
	const shown = entries.slice(0, limit).join(", ");
	const overflow = entries.length - limit;
	return overflow > 0 ? `${shown} (+${overflow} more)` : shown;
}

function formatHostObservedPaths(receipt: HostHandoffReceipt): string {
	if (receipt.worktree !== undefined) {
		if (receipt.worktree.snapshot === "unavailable" || receipt.worktree.changedPaths === undefined) {
			return "[host-observed changes (worktree): not observed]";
		}
		if (receipt.worktree.changedPaths.length === 0) {
			return "[host-observed changes (worktree): none (no net changes)]";
		}
		const items = receipt.worktree.changedPaths.map((entry) => clipText(escapeCheckText(entry), 160));
		return `[host-observed changes (worktree): ${formatBoundedList(items, MAX_HOST_HANDOFF_PATHS)}]`;
	}
	if (receipt.checkoutChanges !== undefined) {
		if (receipt.checkoutChanges.changedPaths.length === 0) {
			return "[host-observed changes (checkout delta): none (no net changes)]";
		}
		const items = receipt.checkoutChanges.changedPaths.map((entry) => clipText(escapeCheckText(entry), 160));
		return `[host-observed changes (checkout delta): ${formatBoundedList(items, MAX_HOST_HANDOFF_PATHS)}]`;
	}
	return "[host-observed changes: not observed]";
}

function formatHostObservedChecks(receipt: HostHandoffReceipt): string {
	const parts: string[] = [];
	const typed = receipt.quality?.typedValidations ?? [];
	if (typed.length > 0) {
		const items = typed.map(
			(entry) =>
				`${clipText(escapeCheckText(entry.sourceId), 120)}@${entry.validatorDigest.slice(0, 12)}=${entry.passed ? "pass" : "fail"}`,
		);
		parts.push(`worker checks: ${formatBoundedList(items, MAX_HOST_HANDOFF_CHECKS)}`);
	}
	const hostChecks = receipt.hostVerification?.checks ?? [];
	if (receipt.hostVerification !== undefined && hostChecks.length > 0) {
		const items = hostChecks.map((check) => {
			const name = clipText(escapeCheckText(check.check), 80);
			if (check.notRun !== undefined) return `${name} (not run: ${escapeCheckText(check.notRun)})`;
			const attrs = [`exit ${check.exitCode}`];
			if (check.memo === true) attrs.push("memo");
			if (check.baseComparison !== undefined) {
				attrs.push(
					check.baseComparison.exitCode !== undefined
						? `base=${escapeCheckText(check.baseComparison.status)} exit ${check.baseComparison.exitCode}`
						: `base=${escapeCheckText(check.baseComparison.status)}`,
				);
			}
			return `${name} (${attrs.join(", ")})`;
		});
		parts.push(
			`host checks (${escapeCheckText(receipt.hostVerification.status)}): ${formatBoundedList(items, MAX_HOST_HANDOFF_CHECKS)}`,
		);
	}
	if (parts.length === 0) return "[host-observed checks: not observed (unmeasured)]";
	return `[host-observed checks: ${parts.join("; ")}]`;
}

function hostObservedMutationNotes(receipt: HostHandoffReceipt): string[] {
	if (receipt.output?.state !== "final" || receipt.output.truncated === true) return [];
	const contract = receipt.quality?.resultContract;
	if (contract?.conformance !== "pass" || !contract.sourceId.startsWith("agent-result-contract:mutation-report:")) {
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(receipt.output.text ?? "");
	} catch {
		// Unparseable output stays untouched; only valid mutation-report objects carry field omissions.
		return [];
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const record = parsed as Record<string, unknown>;
	const notes: string[] = [];
	if (!("mutatedPaths" in record)) notes.push(formatHostObservedPaths(receipt));
	if (!("validations" in record)) notes.push(formatHostObservedChecks(receipt));
	return notes;
}

/**
 * Return the receipt's final output text with derived host-observed evidence
 * for omitted mutation-report fields and any unrun refused package checks
 * appended for downstream consumers. Sealed assistant text is never rewritten.
 */
export function appendUnrunPackageChecksNote(receipt: HostHandoffReceipt): string {
	const text = receipt.output?.state === "final" ? (receipt.output.text ?? "") : "";
	const notes = hostObservedMutationNotes(receipt);
	const unrun = unrunPackageChecksOf(receipt.refusedPackageChecks);
	if (unrun.length > 0) {
		notes.push(`[unrun package checks: ${unrun.map(formatUnrunPackageCheckEntry).join("; ")}]`);
	}
	if (notes.length === 0) return text;
	const block = notes.join("\n");
	return text.length > 0 ? `${text}\n\n${block}` : block;
}
