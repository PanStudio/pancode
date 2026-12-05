// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one line the first interactive launch after an upgrade says.
 *
 * `home.json` is refreshed silently on every boot, so without this the
 * operator who upgraded PanCode would never be told the version moved or
 * that anything at the keyboard changed. This is one
 * sentence per release, for changes an interactive operator meets by typing
 * (a command that now opens elsewhere, a skill that no longer answers), and a
 * pointer to the shipped CHANGELOG for the rest. It is not a release-notes
 * system: a release without a keyboard-facing change gets no entry and the
 * generic line.
 */

import type { UpgradeTransition } from "./state.js";

const KEYBOARD_FACING_CHANGES: Readonly<Record<string, string>> = Object.freeze({});

/**
 * Word choice is load-bearing: the footer classifies a plain string by its
 * text, and "changed" is what makes this a sticky, dismissable notice rather
 * than one that fades in twelve seconds while the operator is still reading.
 */
export function describeUpgradeNotice(transition: UpgradeTransition, settingsNote: string | null = null): string {
	const changes = KEYBOARD_FACING_CHANGES[transition.to];
	const head = `pancode: upgraded ${transition.from} → ${transition.to}.`;
	const tail = `Full notes: CHANGELOG.md, section ${transition.to}.`;
	const line =
		changes === undefined
			? `${head} What changed is in CHANGELOG.md, section ${transition.to}.`
			: `${head} What changed at the keyboard: ${changes} ${tail}`;
	return settingsNote === null ? line : `${line} ${settingsNote}`;
}
