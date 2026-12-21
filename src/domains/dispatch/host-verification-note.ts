// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { RunHostVerificationCheck } from "./types.js";

/** Why a host check never started, worded for a reader; its exit code then reports no run. */
export function hostCheckNotRunNote(notRun: NonNullable<RunHostVerificationCheck["notRun"]>): string {
	if (notRun === "refused") return "refused before launch";
	if (notRun === "unconfigured") return "the check is not configured";
	if (notRun === "unavailable") return "its toolchain is unavailable";
	if (notRun === "nothing-changed") return "nothing changed under it";
	if (notRun === "shutdown") return "a shutdown stopped it before it finished";
	if (notRun === "no-tests") return "its runner collected no tests";
	if (notRun === "checkout-changed") return "the checkout changed during verification";
	return "its process could not start";
}

/** One clause per missing toolchain, naming every host check it kept from running, why, and the remedy (#102). */
export function unavailableHostChecks(
	checks: ReadonlyArray<Pick<RunHostVerificationCheck, "check" | "notRun" | "outputTail">> = [],
): string[] {
	const byReason = new Map<string, string[]>();
	for (const { check, notRun, outputTail } of checks)
		if (notRun === "unavailable") byReason.set(outputTail, [...(byReason.get(outputTail) ?? []), `'${check}'`]);
	return [...byReason].map(
		([reason, names]) => `host ${names.length === 1 ? "check" : "checks"} ${names.join(", ")} never ran: ${reason}`,
	);
}

/** A failing check the base fails the same way: it predates the task and does not reject it. */
export function failsTheSameOnBase(check: Pick<RunHostVerificationCheck, "baseComparison">): boolean {
	return check.baseComparison?.status === "failed" && check.baseComparison.reason === undefined;
}

export function hostCheckBaseNote(check: {
	baseComparison?: RunHostVerificationCheck["baseComparison"] | null;
}): string {
	const comparison = check.baseComparison;
	if (comparison?.status === "failed")
		return comparison.reason !== undefined
			? `the check also fails on base ${comparison.base} (exit ${comparison.exitCode}), but ${comparison.reason}`
			: `the check also fails on base ${comparison.base} (exit ${comparison.exitCode}); this does not establish that the worker caused the failure`;
	if (comparison?.status === "passed") return `the check passes on base ${comparison.base}; it fails on the worker tree`;
	return `the base was not compared${comparison?.reason ? ` (${comparison.reason})` : ""}; whether the failure predates the worker is unknown`;
}
