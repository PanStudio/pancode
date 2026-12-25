// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Allow time to read the shutdown hint before the second Ctrl+C, both before
 * and after hydration.
 */
export const APPLICATION_DOUBLE_TAP_MS = 3_000;

/**
 * The two-press exit, on the start screen and in the running application. One Ctrl+C never leaves; a second one inside
 * the window always does. A press the running application spends on cancelling or protecting something is a `clear`; the
 * start screen has nothing to spend one on, so a hung start can always be left.
 */
export type ExitArm =
	| { readonly kind: "idle" }
	| { readonly kind: "armed"; readonly at: number }
	| { readonly kind: "leaving" };

type ExitArmEvent =
	| { readonly kind: "press"; readonly at: number }
	| { readonly kind: "tick"; readonly at: number }
	/** Another key, or a press that cancelled, closed or cleared something: the operator went on working. */
	| { readonly kind: "clear" };

export const EXIT_IDLE: ExitArm = { kind: "idle" };

/** Returns `arm` itself when the event changes nothing; an exit under way takes no further events. */
export function nextExitArm(arm: ExitArm, event: ExitArmEvent): ExitArm {
	if (arm.kind === "leaving") return arm;
	const inWindow = arm.kind === "armed" && event.kind !== "clear" && event.at - arm.at <= APPLICATION_DOUBLE_TAP_MS;
	if (event.kind === "press") return inWindow ? { kind: "leaving" } : { kind: "armed", at: event.at };
	return inWindow || arm.kind === "idle" ? arm : EXIT_IDLE;
}
